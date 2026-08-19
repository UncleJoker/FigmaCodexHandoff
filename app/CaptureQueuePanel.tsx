"use client";

// Displays durable Figma Desktop tasks without taking ownership of queue polling.
import { handoffApiRequest } from "./handoff-api";
import type { CaptureJob, CaptureWorker } from "./handoff-types";

type CaptureQueuePanelProps = {
  jobs: CaptureJob[];
  workers: CaptureWorker[];
  onClose: () => void;
  onReload: () => Promise<void>;
  onNotice: (message: string) => void;
};

const statusLabels: Record<CaptureJob["status"], string> = {
  queued: "排队中",
  waiting_file: "等待打开文件",
  claimed: "已领取",
  running: "采集中",
  complete: "已完成",
  partial: "部分完成",
  failed: "失败",
  canceled: "已取消",
  skipped: "已跳过",
};

const recoveryLabels: Record<NonNullable<CaptureJob["recovery_state"]>, string> = {
  waiting_auth: "正在自动登录",
  recovering_view: "正在恢复页面",
  restarting_figma: "正在安全重启 Figma",
  waiting_worker: "等待 Worker 恢复",
  waiting_permission: "等待账号或文件权限",
  blocked_external: "等待管理员处理外部验证",
  verifying: "正在校验并补齐采集结果",
};

function recoverySummary(job: CaptureJob) {
  if (!job.recovery_state) return null;
  const nextRetryText = job.next_retry_at && Date.parse(job.next_retry_at) > Date.now()
    ? ` · 下次重试 ${new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(job.next_retry_at))}`
    : "";
  return `${recoveryLabels[job.recovery_state]} · 已恢复 ${job.recovery_attempt_count} 次${nextRetryText}`;
}

function jobProgress(job: CaptureJob) {
  if (!job.total_targets) return 0;
  const currentAttempt = job.attempt_processed_targets ?? job.processed_targets;
  return Math.min(100, Math.round((currentAttempt / job.total_targets) * 100));
}

function resultTime(job: CaptureJob) {
  const value = job.completed_at ?? job.updated_at;
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(new Date(value));
}

function resultHeadline(job: CaptureJob) {
  if (job.status === "complete") return "采集成功";
  if (job.status === "partial") return "部分内容采集成功";
  if (job.status === "skipped") return "未采集，已跳过并继续队列";
  if (job.status === "canceled") return "采集已取消";
  return "采集失败";
}

function synchronizedFileCount(job: CaptureJob) {
  return ["complete", "partial"].includes(job.status) && job.processed_targets > 0 ? 1 : 0;
}

export function CaptureQueuePanel(props: CaptureQueuePanelProps) {
  async function updatePriority(job: CaptureJob, priority: number) {
    try {
      await handoffApiRequest(`/api/capture/jobs/${encodeURIComponent(job.job_id)}`, {
        method: "PATCH",
        body: JSON.stringify({ priority }),
      });
      await props.onReload();
      props.onNotice(`已调整「${job.scope_label}」的采集优先级`);
    } catch (error) {
      props.onNotice(error instanceof Error ? error.message : "调整优先级失败");
    }
  }

  async function cancelJob(job: CaptureJob) {
    try {
      await handoffApiRequest(`/api/capture/jobs/${encodeURIComponent(job.job_id)}/cancel`, { method: "POST" });
      await props.onReload();
      props.onNotice(`已取消「${job.scope_label}」采集任务`);
    } catch (error) {
      props.onNotice(error instanceof Error ? error.message : "取消任务失败");
    }
  }

  async function retryJob(job: CaptureJob) {
    try {
      await handoffApiRequest(`/api/capture/jobs/${encodeURIComponent(job.job_id)}/retry`, { method: "POST" });
      await props.onReload();
      props.onNotice(`已重新连接 Figma，并从「${job.scope_label}」的断点继续`);
    } catch (error) {
      props.onNotice(error instanceof Error ? error.message : "重试采集失败");
    }
  }

  const activeJobs = props.jobs.filter((job) => ["queued", "waiting_file", "claimed", "running"].includes(job.status));
  const historyJobs = props.jobs.filter((job) => !activeJobs.includes(job))
    .sort((left, right) => Date.parse(right.completed_at ?? right.updated_at) - Date.parse(left.completed_at ?? left.updated_at))
    .slice(0, 20);
  const latestJob = historyJobs[0] ?? null;
  const currentWorkers = [...new Map(
    props.workers.filter((worker) => worker.online)
      .sort((left, right) => Date.parse(right.last_seen_at) - Date.parse(left.last_seen_at))
      .map((worker) => [worker.file_key, worker]),
  ).values()];

  return (
    <div className="capture-queue-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && props.onClose()}>
      <section className="capture-queue-panel" aria-label="Figma 本地采集队列">
        <header>
          <div><p className="eyebrow">LOCAL CAPTURE</p><h2>本地采集队列</h2><p>多人可同时提交；一台 Figma Desktop 最多并行采集 5 个文件。</p></div>
          <button onClick={props.onClose} aria-label="关闭采集队列">×</button>
        </header>
        <div className="capture-worker-list">
          {currentWorkers.length ? currentWorkers.map((worker) => (
            <article key={worker.file_key} className="online">
              <span /><div><strong>{worker.file_name}</strong><small>{`Worker 在线 · ${worker.page_name ?? "当前文件"}`}</small></div>
            </article>
          )) : <p>自动采集代理待命；提交任务后会打开对应 Figma 文件并启动插件。</p>}
        </div>
        <div className="capture-queue-scroll">
          <h3>当前任务 <span>{activeJobs.length}</span></h3>
          {activeJobs.length ? activeJobs.map((job) => (
            <article className="capture-job-card" key={job.job_id}>
              <div className="capture-job-heading"><div><strong>{job.file_name} · {job.scope_label}</strong><small>{statusLabels[job.status]} · 优先级 {job.priority}{job.completion_policy === "required" ? " · 必须完成" : ""}{job.request_count > 1 ? ` · ${job.request_count} 次请求已合并` : ""}</small></div><b>{jobProgress(job)}%</b></div>
              <progress max="100" value={jobProgress(job)} />
              <p>{job.status === "waiting_file"
                ? `自动采集代理正在打开「${job.file_name}」并启动插件，无需人工操作。`
                : `本轮已检查 ${job.attempt_processed_targets ?? job.processed_targets}/${job.total_targets || "?"}，累计确认 ${job.processed_targets} 个，实际更新 ${job.changed_targets}`}</p>
              {job.progress_message && <p>{job.progress_message}</p>}
              {recoverySummary(job) && <p className="capture-job-recovery">{recoverySummary(job)}</p>}
              {job.last_recovery_action && <p>{`最近动作：${job.last_recovery_action}`}</p>}
              {job.error_message && <p className="capture-job-error">{job.error_message}</p>}
              <div className="capture-job-actions">
                {["queued", "waiting_file"].includes(job.status) && <button onClick={() => updatePriority(job, job.priority + 10)}>提高优先级</button>}
                <button className="retry" onClick={() => retryJob(job)}>立即重试</button>
                <button onClick={() => cancelJob(job)}>取消任务</button>
              </div>
            </article>
          )) : <div className="capture-queue-empty">当前没有等待中的采集任务。</div>}

          <h3>最新采集结果</h3>
          {latestJob ? (
            <article className={`capture-latest-result ${latestJob.status}`}>
              <div className="capture-result-heading">
                <span>{statusLabels[latestJob.status]}</span><time>{resultTime(latestJob)}</time>
              </div>
              <strong>{latestJob.file_name} · {latestJob.scope_label}</strong>
              <p>{resultHeadline(latestJob)}</p>
              <div className="capture-result-metrics">
                <span><b>{synchronizedFileCount(latestJob)}</b> 个文件</span>
                <span><b>{latestJob.processed_targets}</b> 个已检查</span>
                <span><b>{latestJob.changed_targets}</b> 个已更新</span>
                <span><b>{latestJob.failure_count}</b> 个失败</span>
              </div>
              {latestJob.error_message && <details><summary>查看失败原因</summary><p>{latestJob.error_message}</p></details>}
              {["failed", "canceled", "skipped"].includes(latestJob.status) && <button className="capture-result-retry" onClick={() => retryJob(latestJob)}>重试此次采集</button>}
            </article>
          ) : <div className="capture-queue-empty">还没有已结束的采集记录。</div>}

          <h3>最近记录 <span>{historyJobs.length}</span></h3>
          {historyJobs.slice(1).map((job) => (
            <article className="capture-job-history" key={job.job_id}>
              <div className="capture-history-copy">
                <div><span className={`capture-history-status ${job.status}`}>{statusLabels[job.status]}</span><time>{resultTime(job)}</time></div>
                <strong>{job.file_name} · {job.scope_label}</strong>
                <small>同步 {synchronizedFileCount(job)} 个文件 · 检查 {job.processed_targets} 个 · 更新 {job.changed_targets} 个 · 失败 {job.failure_count} 个</small>
                {job.error_message && <details><summary>失败原因</summary><p>{job.error_message}</p></details>}
              </div>
              <div className="capture-job-history-actions">
                <span>{job.processed_targets}/{job.total_targets || job.processed_targets || 0}</span>
                {["failed", "canceled", "skipped"].includes(job.status) && <button onClick={() => retryJob(job)}>重试</button>}
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
