export interface RemoteThreadPill {
  hostLabel: string;
  threadId: string;
  projectId: string | null;
  messageSeq: string | null;
  compactLabel: string;
  href: string;
}

const PROJECT_THREAD_PATH = /^\/projects\/([A-Za-z0-9_-]+)\/threads\/(thr_[A-Za-z0-9_-]+)\/?$/u;
const BARE_THREAD_PATH = /^\/threads\/(thr_[A-Za-z0-9_-]+)\/?$/u;
const GETBB_HOST = /^([a-z0-9-]+)\.getbb\.app$/iu;
const MSG_HASH = /^#msg=(0|[1-9]\d*)$/u;
const RAW_URL_TEXT = /^https?:\/\//iu;

export function formatHostLabel(url: URL): string {
  const getbb = GETBB_HOST.exec(url.hostname);
  if (getbb) return getbb[1].toLowerCase();
  return url.port ? `${url.hostname}:${url.port}` : url.hostname;
}

export function isRawUrlLabel(text: string): boolean {
  return RAW_URL_TEXT.test(text.trim());
}

export function parseRemoteThreadUrl(rawHref: string, currentOrigin: string): RemoteThreadPill | null {
  if (!rawHref || rawHref.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(rawHref, currentOrigin);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.origin === currentOrigin) return null;

  let projectId: string | null = null;
  let threadId: string | null = null;
  const withProject = PROJECT_THREAD_PATH.exec(url.pathname);
  if (withProject) {
    projectId = withProject[1];
    threadId = withProject[2];
  } else {
    const bare = BARE_THREAD_PATH.exec(url.pathname);
    if (bare) threadId = bare[1];
  }
  if (!threadId) return null;

  const hostLabel = formatHostLabel(url);
  const msgMatch = MSG_HASH.exec(url.hash);
  const messageSeq = msgMatch ? msgMatch[1] : null;
  const compactLabel = messageSeq
    ? `${hostLabel} · ${threadId} · #${messageSeq}`
    : `${hostLabel} · ${threadId}`;

  return {
    hostLabel,
    threadId,
    projectId,
    messageSeq,
    compactLabel,
    href: url.href,
  };
}
