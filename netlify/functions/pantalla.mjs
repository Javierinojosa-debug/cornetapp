// CornetApp — reconocimiento para la pantalla redonda (ESP32-S3 AMOLED).
// La placa graba unos segundos con su micrófono y envía un WAV (16 kHz, mono, 16 bits).
// Aquí se hace lo mismo que en la app: primero el catálogo propio de huellas (base.json +
// marchas aprendidas en Netlify Blobs) y, si no aparece, AudD. Se responde con la ficha.
//
// POST /api/pantalla               → JSON
// POST /api/pantalla?formato=lineas → texto plano, una línea por campo (fácil de leer en la placa):
//   OK | NADA | ERROR
//   título
//   compositor (y año)
//   hermandad o banda
//   origen (catálogo / AudD)
//   tipo de formación
//   todas las hermandades (separadas por " · ")
//   nota de la ficha
//   banda de la grabación reconocida
//   minuto de la marcha que sonaba (m:ss, solo con huella acústica)
//   confianza (0-100)
//   disco (AudD)
import Huellas from "../../huellas.js";
import { getStore } from "@netlify/blobs";

const MAX_BYTES = 2 * 1024 * 1024;   // ~60 s de audio como mucho

const norm = (s) =>
  (s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

// WAV PCM 16 bits mono → Float32Array normalizada (pico 0,9), como hace la app
export function wavAPcm(buf) {
  const dv = new DataView(buf);
  if (buf.byteLength < 44 || dv.getUint32(0, false) !== 0x52494646) throw new Error("No es un WAV");
  let off = 12, datos = null, canales = 1, sr = 16000, bits = 16;
  while (off + 8 <= buf.byteLength) {
    const id = dv.getUint32(off, false), len = dv.getUint32(off + 4, true);
    if (id === 0x666d7420) { canales = dv.getUint16(off + 10, true); sr = dv.getUint32(off + 12, true); bits = dv.getUint16(off + 22, true); }
    if (id === 0x64617461) { datos = [off + 8, Math.min(len, buf.byteLength - off - 8)]; break; }
    off += 8 + len + (len & 1);
  }
  if (!datos || bits !== 16) throw new Error("WAV no compatible");
  const n = Math.floor(datos[1] / 2 / canales);
  let pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) pcm[i] = dv.getInt16(datos[0] + i * 2 * canales, true) / 32768;
  if (sr !== 16000) {                                  // remuestreo lineal simple si hiciera falta
    const m = Math.floor((n * 16000) / sr), o = new Float32Array(m);
    for (let i = 0; i < m; i++) { const x = (i * sr) / 16000, k = Math.floor(x), f = x - k; o[i] = pcm[k] * (1 - f) + (pcm[Math.min(n - 1, k + 1)] || 0) * f; }
    pcm = o;
  }
  let dc = 0;
  for (const v of pcm) dc += v;
  dc /= Math.max(1, pcm.length);
  let pico = 0;
  for (let i = 0; i < pcm.length; i++) { pcm[i] -= dc; pico = Math.max(pico, Math.abs(pcm[i])); }
  const g = pico > 0 ? Math.min(40, 0.9 / pico) : 1;
  for (let i = 0; i < pcm.length; i++) pcm[i] *= g;
  return pcm;
}

async function cargarBase(origen) {
  const estaticas = await fetch(new URL("/huellas/base.json", origen)).then((r) => (r.ok ? r.json() : { marchas: [] })).catch(() => ({ marchas: [] }));
  let aprendidas = [];
  try {
    const store = getStore({ name: "marchas", consistency: "strong" });
    const { blobs } = await store.list();
    aprendidas = (await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" }).catch(() => null)))).filter(Boolean);
  } catch (e) {
    console.warn("pantalla: sin marchas aprendidas", e.message);
  }
  return Huellas.prepararBase({ marchas: [...(estaticas.marchas || []), ...aprendidas] });
}

async function cargarCatalogo(origen) {
  try {
    const txt = await fetch(new URL("/catalogo.js", origen)).then((r) => (r.ok ? r.text() : ""));
    const w = {};
    new Function("window", txt)(w);                    // catalogo.js define window.CATALOGO_BASE
    return w.CATALOGO_BASE || [];
  } catch {
    return [];
  }
}

function ficha(catalogo, titulo) {
  const t = norm(titulo);
  return catalogo.find((m) => [m.titulo, ...(m.alias || [])].some((a) => norm(a) === t)) ||
         catalogo.find((m) => [m.titulo, ...(m.alias || [])].some((a) => { const n = norm(a); return n && (t.includes(n) || n.includes(t)); })) ||
         null;
}

async function audd(buf, token) {
  const fd = new FormData();
  fd.append("file", new Blob([buf], { type: "audio/wav" }), "clip.wav");
  if (token) fd.append("api_token", token);
  const r = await fetch("https://api.audd.io/", { method: "POST", body: fd });
  const data = await r.json();
  if (data.status === "error") throw new Error(data.error?.error_message || "Error de AudD");
  return data.result || null;
}

function responder(formato, obj, status = 200) {
  if (formato === "lineas") {
    const lineas = obj.ok === false ? ["ERROR", obj.error || "Error"] :
      !obj.encontrada ? ["NADA"] :
      ["OK", obj.titulo || "", obj.autor || "", obj.hermandad || "", obj.origen || "",
       obj.tipo || "", (obj.hermandades || []).join(" · "), obj.nota || "", obj.banda || "",
       obj.minuto || "", obj.confianza != null ? String(Math.round(obj.confianza * 100)) : "", obj.disco || ""]
        .map((l) => String(l).replace(/[\r\n]+/g, " "));
    return new Response(lineas.join("\n") + "\n", { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

export default async (req) => {
  const formato = new URL(req.url).searchParams.get("formato");
  if (req.method !== "POST") return responder(formato, { ok: false, error: "Método no permitido" }, 405);
  const buf = await req.arrayBuffer();
  if (buf.byteLength < 16000) return responder(formato, { ok: false, error: "Grabación demasiado corta" }, 400);
  if (buf.byteLength > MAX_BYTES) return responder(formato, { ok: false, error: "Grabación demasiado larga" }, 413);

  let pcm;
  try { pcm = wavAPcm(buf); } catch (e) { return responder(formato, { ok: false, error: e.message }, 400); }

  const [base, catalogo] = await Promise.all([cargarBase(req.url), cargarCatalogo(req.url)]);

  // 1) Catálogo propio de huellas
  let local = null;
  if (base.marchas.length) {
    const q = Huellas.analizar(pcm, true);
    local = Huellas.decidir(Huellas.buscar(base, q), q.hashes.length, q.segundos);
  }
  console.log("pantalla", JSON.stringify({ bytes: buf.byteLength, segundos: (pcm.length / 16000).toFixed(1), local: local?.titulo || null, metodo: local?.metodo || null }));
  if (local) {
    const f = ficha(catalogo, local.titulo);
    const seg = Math.round(local.segundo || 0);
    return responder(formato, {
      ok: true, encontrada: true, origen: "catálogo", metodo: local.metodo, confianza: local.confianza,
      titulo: f?.titulo || local.titulo,
      autor: f ? [f.compositor, f.anio].filter(Boolean).join(", ") : "",
      hermandad: f?.hermandades?.[0] || local.banda || "",
      tipo: f?.tipo || "", hermandades: f?.hermandades || [], nota: f?.nota || "",
      banda: local.banda || "",
      minuto: local.metodo === "acustica" && seg > 0 ? `${Math.floor(seg / 60)}:${String(seg % 60).padStart(2, "0")}` : "",
    });
  }

  // 2) AudD
  const token = globalThis.Netlify?.env?.get("AUDD_API_TOKEN") ?? process.env.AUDD_API_TOKEN;
  let r = null;
  try { r = await audd(buf, token); } catch (e) { return responder(formato, { ok: false, error: e.message }, 502); }
  if (!r) return responder(formato, { ok: true, encontrada: false });
  const f = ficha(catalogo, r.title);
  return responder(formato, {
    ok: true, encontrada: true, origen: "AudD",
    titulo: f?.titulo || r.title || "",
    autor: f ? [f.compositor, f.anio].filter(Boolean).join(", ") : r.artist || "",
    hermandad: f?.hermandades?.[0] || "",
    tipo: f?.tipo || "", hermandades: f?.hermandades || [], nota: f?.nota || "",
    banda: r.artist || "", disco: [r.album, (r.release_date || "").slice(0, 4)].filter(Boolean).join(", "),
  });
};

export const config = { path: "/api/pantalla" };
