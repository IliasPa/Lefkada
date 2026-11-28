/** The commit this build was made from (see next.config.js) and where to read it. */
export const BUILD_COMMIT = process.env.NEXT_PUBLIC_BUILD_COMMIT ?? 'unknown';
export const REPO_URL = 'https://github.com/IliasPa/Lefkada';

/** A published commit is 40 hex characters; anything else ("unknown",
 *  "…-dirty") is a build that cannot be matched to the public code. */
export const buildIsPublished = /^[0-9a-f]{40}$/.test(BUILD_COMMIT);
export const buildCommitUrl = buildIsPublished ? `${REPO_URL}/commit/${BUILD_COMMIT}` : REPO_URL;

/**
 * Content-Security-Policy: the browser itself refuses to let these pages talk
 * to anything outside this list — so a compromised dependency (or an injected
 * script) cannot quietly send a vote, a ticket or a session to another server.
 *
 *   connect-src — where data can be SENT: this site and the Supabase project.
 *   img-src     — images only from the hosts the app really uses (an image
 *                 address is otherwise a way to smuggle data out).
 *   frame-src   — the explainer videos (YouTube's no-cookie player).
 *
 * Limits, honestly: Next.js's static export needs inline scripts, so this is
 * not a defence against script injection as such; and a page can always
 * navigate the whole tab to another address. It also cannot protect against
 * someone who changes the deployed site itself — that is what the build-commit
 * check (scripts/verify-live.mjs) is for. Not applied in `next dev`, whose
 * hot-reloading needs eval and a websocket.
 *
 * v2.2 — /admin only (`page = 'admin'`): the inbox's sorting model runs in the
 * mayor's browser, so that one page may also DOWNLOAD the model files from
 * Hugging Face (MODEL_HOSTS) and run WebAssembly ('wasm-unsafe-eval'). Every
 * other page — voting included — keeps the policy above unchanged. The policy
 * is fixed when a page is loaded, so /admin must be entered with a full page
 * load (a typed address or a notification), never a client-side link from the
 * public app; nothing links to it today.
 */
export const MODEL_HOSTS = 'https://huggingface.co https://*.hf.co';

export function contentSecurityPolicy(page: 'site' | 'admin' = 'site'): string | null {
  if (process.env.NODE_ENV !== 'production') return null;
  const supabase = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').trim().replace(/\/+$/, '');
  const backend = /^https:\/\/[a-z0-9.-]+$/i.test(supabase) ? ` ${supabase}` : '';
  // v2.1: the independent relay ballots are sent through, when one is configured.
  let relay = '';
  try {
    const r = (process.env.NEXT_PUBLIC_BALLOT_RELAY_URL ?? '').trim();
    if (r) relay = ` ${new URL(r).origin}`;
  } catch { /* not a URL — the relay simply stays unreachable */ }
  const admin = page === 'admin';
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${admin ? " 'wasm-unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    `connect-src 'self'${backend}${relay}${admin ? ` ${MODEL_HOSTS}` : ''}`,
    "img-src 'self' data: blob: https://lefkada.gov.gr https://www.lefkada.gov.gr"
      + ` https://commons.wikimedia.org https://upload.wikimedia.org https://*.tile.openstreetmap.org${backend}`,
    'frame-src https://www.youtube-nocookie.com',
    "font-src 'self' data:",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}
