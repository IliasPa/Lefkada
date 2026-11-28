/**
 * v2.2 — the inbox's sorting model, in the mayor's browser (Transformers.js).
 *
 * What goes over the network: the model files, DOWNLOADED once from Hugging
 * Face (pinned to MODEL.revision) and then kept in the browser's cache; and the
 * ONNX runtime, which ships with this site. What never does: any message — the
 * text is turned into numbers right here, and only /admin's security policy
 * even allows Hugging Face (see lib/build.ts).
 *
 * Imported only by the inbox, and only when sorting is switched on, so no
 * other page downloads any of it.
 */
import { MODEL, type Vec } from './inboxAi';

type Embedder = (texts: string[], opts: { pooling: 'mean'; normalize: boolean }) => Promise<{ tolist(): number[][] }>;

export interface Progress { loaded: number; total: number }

/** ONNX runtime's WebAssembly, copied into this site's build (content-hashed) — never fetched from a CDN. */
const RUNTIME_WASM = new URL('../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm', import.meta.url);

let loading: Promise<Embedder> | null = null;

export function loadModel(onProgress?: (p: Progress) => void): Promise<Embedder> {
  if (!loading) {
    loading = (async () => {
      const t = await import('@huggingface/transformers');
      t.env.allowLocalModels = false;  // nothing to look for on this site
      t.env.useBrowserCache = true;    // download once per device
      const wasm = t.env.backends.onnx.wasm;
      if (wasm) {
        // The runtime file comes from this site (bundled at build time), not a CDN.
        wasm.wasmPaths = { wasm: RUNTIME_WASM.href };
        wasm.numThreads = 1;           // a static host is not cross-origin isolated
        wasm.proxy = false;
      }
      const files = new Map<string, Progress>();
      const pipe = await t.pipeline('feature-extraction', MODEL.id, {
        dtype: MODEL.dtype,
        revision: MODEL.revision,
        progress_callback: (e: { status: string; file?: string; loaded?: number; total?: number }) => {
          if (e.status !== 'progress' || !e.file || !onProgress) return;
          files.set(e.file, { loaded: e.loaded ?? 0, total: e.total ?? 0 });
          let loaded = 0; let total = 0;
          files.forEach((f) => { loaded += f.loaded; total += f.total; });
          onProgress({ loaded, total });
        },
      });
      return pipe as unknown as Embedder;
    })();
    loading.catch(() => { loading = null; });
  }
  return loading;
}

/** Whether the model is already on this device (then sorting may start without asking). */
export async function modelIsCached(): Promise<boolean> {
  try {
    if (typeof caches === 'undefined') return false;
    const cache = await caches.open('transformers-cache');
    const url = `https://huggingface.co/${MODEL.id}/resolve/${MODEL.revision}/onnx/model_quantized.onnx`;
    return !!(await cache.match(url));
  } catch {
    return false;
  }
}

/** Vectors for texts, a few at a time (short batches pad less). */
export async function embed(texts: string[]): Promise<Vec[]> {
  const model = await loadModel();
  const out: Vec[] = [];
  for (let i = 0; i < texts.length; i += 8) {
    const batch = texts.slice(i, i + 8).map((x) => MODEL.prefix + x.slice(0, 2000));
    out.push(...(await model(batch, { pooling: 'mean', normalize: true })).tolist());
  }
  return out;
}
