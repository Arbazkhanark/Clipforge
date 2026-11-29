// Editing settings: what the user chose in the editor. They are stored SEPARATELY from media (as a template that
// refers to media only by id) and never change an original file. Validation reuses the renderer's own rules.
import { ASPECT_RATIOS, computeRenderLayout, validateRenderSettings, type AspectRatio, type MaxResolution, type RenderSettings } from "../render/ffmpeg-command.ts";

export interface EditingSettings {
  aspect: AspectRatio;
  background: { kind: "solid"; colorHex: string } | { kind: "blur"; strength: number } | { kind: "image"; mediaId: string };
  zoom: number;
  offsetX: number;
  offsetY: number;
  /** Source-time range in seconds. A null end means the full remaining source duration. */
  trim: { startSeconds: number; endSeconds: number | null };
  /** Drawn around the main video itself, not around the whole canvas. */
  border: { thicknessPx: number; colorHex: string };
  /** An image from the user's own library, placed by its centre (fractions of the canvas). */
  logo: null | { mediaId: string; widthFraction: number; centerX: number; centerY: number; opacity: number };
  /** Optional versioned composition. Absent on legacy settings, which continue to render unchanged. */
  layers?: CompositionLayer[];
}

export interface CompositionLayer {
  id: string;
  mediaId: string;
  name: string;
  kind: "video" | "image" | "gif";
  role: "main" | "background" | "overlay" | "logo";
  x: number;
  y: number;
  width: number;
  height: number;
  opacity: number;
  fit: "contain" | "cover";
  /** Optional so settings saved before the composition inspector remain unchanged. */
  aspectRatioLocked?: boolean;
  visible: boolean;
  locked: boolean;
  border: { thicknessPx: number; colorHex: string };
}

export const DEFAULT_EDITING_SETTINGS: EditingSettings = {
  aspect: "9:16", background: { kind: "blur", strength: 20 }, zoom: 1, offsetX: 0, offsetY: 0, trim: { startSeconds: 0, endSeconds: null }, border: { thicknessPx: 0, colorHex: "#ffffff" }, logo: null,
};

/** Per-video saved settings use this name in the template table. They are not user templates and do not use the template cap. */
export const videoSettingsName = (mediaId: string): string => `v:${mediaId}`;
export const isReservedTemplateName = (name: string): boolean => name.startsWith("v:");

/** Only used to run the range checks; the real source dimensions do not affect which values are allowed. */
// Generic settings parsing validates trim structure. Per-video bounds are checked against verified
// media metadata by the editor/export handlers and again against ffprobe in the renderer.
const NOMINAL_SOURCE = { width: 1920, height: 1080, durationSeconds: 180 };
const ID = /^[A-Za-z0-9_-]{1,64}$/;

export type ParsedSettings = { ok: true; settings: EditingSettings } | { ok: false; problems: string[] };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Turns the editor's JSON-like input into settings, or explains every problem. Unknown keys are dropped. */
export function parseEditingSettings(raw: unknown): ParsedSettings {
  if (!isObject(raw)) return { ok: false, problems: ["Settings must be an object."] };
  const problems: string[] = [];
  const num = (value: unknown, label: string): number => { if (typeof value !== "number" || !Number.isFinite(value)) { problems.push(`${label} must be a number.`); return 0; } return value; };

  const aspect = raw["aspect"];
  if (typeof aspect !== "string" || !(ASPECT_RATIOS as readonly string[]).includes(aspect)) problems.push("Choose a supported aspect ratio.");

  let background: EditingSettings["background"] = DEFAULT_EDITING_SETTINGS.background;
  const bg = raw["background"];
  if (!isObject(bg)) problems.push("Choose a background.");
  else if (bg["kind"] === "solid") background = { kind: "solid", colorHex: typeof bg["colorHex"] === "string" ? bg["colorHex"] : "" };
  else if (bg["kind"] === "blur") background = { kind: "blur", strength: num(bg["strength"], "Blur strength") };
  else if (bg["kind"] === "image") {
    if (typeof bg["mediaId"] !== "string" || !ID.test(bg["mediaId"])) problems.push("The background image must be one of your images.");
    else background = { kind: "image", mediaId: bg["mediaId"] };
  } else problems.push("Background must be a solid colour, a blurred copy of the video, or one of your images.");

  const border = isObject(raw["border"]) ? raw["border"] : null;
  if (!border) problems.push("Border settings are missing.");
  const thicknessPx = num(border?.["thicknessPx"], "Border thickness");
  const borderColor = typeof border?.["colorHex"] === "string" ? border["colorHex"] : "#000000";

  const trim = raw["trim"] === undefined ? DEFAULT_EDITING_SETTINGS.trim : isObject(raw["trim"]) ? raw["trim"] : null;
  if (!trim) problems.push("Trim settings are missing or invalid.");
  const trimStart = num(trim?.["startSeconds"], "Trim start time");
  const trimEndRaw = trim?.["endSeconds"];
  const trimEnd = trimEndRaw === null ? null : num(trimEndRaw, "Trim end time");
  if (trimStart < 0) problems.push("Trim start time cannot be negative.");
  if (trimEnd !== null && trimEnd <= trimStart) problems.push("Trim end time must be greater than the start time.");

  let logo: EditingSettings["logo"] = null;
  const rawLogo = raw["logo"];
  if (rawLogo !== null && rawLogo !== undefined) {
    if (!isObject(rawLogo) || typeof rawLogo["mediaId"] !== "string" || !ID.test(rawLogo["mediaId"])) problems.push("The logo must be one of your images.");
    else logo = { mediaId: rawLogo["mediaId"], widthFraction: num(rawLogo["widthFraction"], "Logo width"), centerX: num(rawLogo["centerX"], "Logo horizontal position"), centerY: num(rawLogo["centerY"], "Logo vertical position"), opacity: num(rawLogo["opacity"], "Logo opacity") };
  }

  let layers: CompositionLayer[] | undefined;
  if (raw["layers"] !== undefined) {
    const rawLayers = raw["layers"];
    if (!Array.isArray(rawLayers) || rawLayers.length < 1 || rawLayers.length > 12) problems.push("A composition must contain 1 to 12 media layers.");
    else {
      const seen = new Set<string>();
      layers = [];
      for (const [index, value] of rawLayers.entries()) {
        if (!isObject(value)) { problems.push(`Layer ${index + 1} is invalid.`); continue; }
        const id = value["id"], mediaId = value["mediaId"], name = value["name"], kind = value["kind"], role = value["role"], fit = value["fit"];
        if (typeof id !== "string" || !ID.test(id) || seen.has(id)) { problems.push(`Layer ${index + 1} has an invalid or duplicate id.`); continue; }
        seen.add(id);
        if (typeof mediaId !== "string" || !ID.test(mediaId)) problems.push(`Layer ${index + 1} must reference an available media asset.`);
        if (typeof name !== "string" || name.trim().length < 1 || name.length > 80) problems.push(`Layer ${index + 1} needs a name of at most 80 characters.`);
        if (kind !== "video" && kind !== "image" && kind !== "gif") problems.push(`Layer ${index + 1} has an unsupported media type.`);
        if (role !== "main" && role !== "background" && role !== "overlay" && role !== "logo") problems.push(`Layer ${index + 1} has an unsupported role.`);
        if (role === "main" && kind !== "video") problems.push("The main composition layer must be a video.");
        if (fit !== "contain" && fit !== "cover") problems.push(`Layer ${index + 1} has an unsupported fit mode.`);
        const x = num(value["x"], `Layer ${index + 1} horizontal position`), y = num(value["y"], `Layer ${index + 1} vertical position`);
        const width = num(value["width"], `Layer ${index + 1} width`), height = num(value["height"], `Layer ${index + 1} height`), opacity = num(value["opacity"], `Layer ${index + 1} opacity`);
        if (value["aspectRatioLocked"] !== undefined && typeof value["aspectRatioLocked"] !== "boolean") problems.push(`Layer ${index + 1} aspect-ratio lock is invalid.`);
        const layerBorder = isObject(value["border"]) ? value["border"] : {};
        const layerBorderThickness = layerBorder["thicknessPx"] === undefined ? 0 : num(layerBorder["thicknessPx"], `Layer ${index + 1} border thickness`);
        const layerBorderColor = typeof layerBorder["colorHex"] === "string" ? layerBorder["colorHex"] : "#ffffff";
        if (typeof value["visible"] !== "boolean" || typeof value["locked"] !== "boolean") problems.push(`Layer ${index + 1} visibility and lock settings are invalid.`);
        if (x < 0 || x > 1 || y < 0 || y > 1 || width < 0.01 || width > 2 || height < 0.01 || height > 2 || opacity < 0 || opacity > 1) problems.push(`Layer ${index + 1} position, size, or opacity is outside the supported range.`);
        if (!Number.isInteger(layerBorderThickness) || layerBorderThickness < 0 || layerBorderThickness > 40 || (layerBorderThickness > 0 && !/^#[0-9a-fA-F]{6}$/.test(layerBorderColor))) problems.push(`Layer ${index + 1} border settings are invalid.`);
        if (typeof mediaId === "string" && ID.test(mediaId) && typeof name === "string" && (kind === "video" || kind === "image" || kind === "gif") && (role === "main" || role === "background" || role === "overlay" || role === "logo") && (fit === "contain" || fit === "cover")) {
          layers.push({ id, mediaId, name: name.trim(), kind, role, x, y, width, height, opacity, fit, ...(typeof value["aspectRatioLocked"] === "boolean" ? { aspectRatioLocked: value["aspectRatioLocked"] } : {}), visible: value["visible"] === true, locked: value["locked"] === true, border: { thicknessPx: layerBorderThickness, colorHex: layerBorderColor } });
        }
      }
      if (layers.filter((layer) => layer.role === "main").length !== 1) problems.push("A composition must contain exactly one main video layer.");
    }
  }

  const settings: EditingSettings = { aspect: aspect as AspectRatio, background, zoom: num(raw["zoom"], "Zoom"), offsetX: num(raw["offsetX"], "Horizontal position"), offsetY: num(raw["offsetY"], "Vertical position"), trim: { startSeconds: trimStart, endSeconds: trimEnd }, border: { thicknessPx, colorHex: borderColor }, logo, ...(layers ? { layers } : {}) };
  if (problems.length > 0) return { ok: false, problems };

  // Range and colour rules come from the renderer itself, so the editor can never accept what the renderer would refuse.
  const rangeProblems = validateRenderSettings(toRenderSettings(settings, "1080p"), NOMINAL_SOURCE);
  return rangeProblems.length > 0 ? { ok: false, problems: rangeProblems } : { ok: true, settings };
}

/** Editing settings -> renderer settings. The resolution cap comes from the PLAN, never from the saved settings. */
export function toRenderSettings(s: EditingSettings, maxResolution: MaxResolution): RenderSettings {
  const trim = s.trim ?? DEFAULT_EDITING_SETTINGS.trim;
  return {
    aspect: s.aspect, maxResolution, background: s.background.kind === "image" ? { kind: "image" } : s.background, zoom: s.zoom, offsetX: s.offsetX, offsetY: s.offsetY, border: s.border,
    ...(s.layers ? { layers: s.layers } : {}),
    ...(trim.startSeconds !== 0 || trim.endSeconds !== null ? { trim } : {}),
    ...(s.logo ? { logo: { widthFraction: s.logo.widthFraction, centerX: s.logo.centerX, centerY: s.logo.centerY, opacity: s.logo.opacity } } : {}),
  };
}

/** Check a structurally valid trim range against the source duration from verified metadata or ffprobe. */
export function trimDurationProblems(trim: EditingSettings["trim"], sourceDurationSeconds: number): string[] {
  if (!Number.isFinite(sourceDurationSeconds) || sourceDurationSeconds <= 0) return ["The source video duration is unavailable."];
  const end = trim.endSeconds ?? sourceDurationSeconds;
  if (trim.startSeconds < 0 || !Number.isFinite(trim.startSeconds)) return ["Trim start time cannot be negative."];
  if (!Number.isFinite(end) || end <= trim.startSeconds) return ["Trim end time must be greater than the start time."];
  if (end > sourceDurationSeconds) return ["The trim range cannot extend past the source video's duration."];
  return [];
}

export interface PreviewLayout {
  canvas: { width: number; height: number };
  /** The video picture itself (without its border). */
  video: { x: number; y: number; width: number; height: number };
  /** The whole main-video area including the border. Equals `video` when there is no border. */
  borderBox: { x: number; y: number; width: number; height: number };
  borderPx: number;
  logo: null | { x: number; y: number; width: number; height: number };
}

/** Where everything goes for the preview sketch. Same maths as the renderer (computeRenderLayout). */
export function computePreviewLayout(s: EditingSettings, source: { width: number; height: number }, logoAspect = 1, maxResolution: MaxResolution = "1080p"): PreviewLayout {
  const layout = computeRenderLayout(toRenderSettings(s, maxResolution), { width: source.width, height: source.height, durationSeconds: 1 });
  const { canvas, box, border } = layout;
  let logo: PreviewLayout["logo"] = null;
  if (s.logo && layout.logoWidth) {
    const height = Math.round(layout.logoWidth / (logoAspect > 0 ? logoAspect : 1));
    logo = { width: layout.logoWidth, height, x: Math.round(s.logo.centerX * canvas.width - layout.logoWidth / 2), y: Math.round(s.logo.centerY * canvas.height - height / 2) };
  }
  return { canvas, borderPx: border, borderBox: { ...box }, video: { x: box.x + border, y: box.y + border, width: layout.videoWidth, height: layout.videoHeight }, logo };
}

/** Build the editable main layer from legacy geometry so old templates/settings open without changing their render. */
export function compositionLayersForSource(settings: EditingSettings, source: { id: string; title: string; width: number | null; height: number | null }): CompositionLayer[] {
  if (settings.layers) return settings.layers.map((layer) => ({ ...layer, border: { ...layer.border } }));
  const layout = computePreviewLayout(settings, { width: source.width ?? 1920, height: source.height ?? 1080 });
  return [{
    id: "main-source", mediaId: source.id, name: source.title || "Main video", kind: "video", role: "main",
    x: (layout.video.x + layout.video.width / 2) / layout.canvas.width,
    y: (layout.video.y + layout.video.height / 2) / layout.canvas.height,
    width: layout.video.width / layout.canvas.width, height: layout.video.height / layout.canvas.height,
    opacity: 1, fit: "contain", visible: true, locked: false,
    border: { thicknessPx: settings.border.thicknessPx, colorHex: settings.border.colorHex },
  }];
}

/** Adjusts one layer's canvas-relative box while preserving its width/height ratio when locked. */
export function resizeCompositionLayer(layer: Pick<CompositionLayer, "width" | "height" | "aspectRatioLocked">, requested: { width?: number; height?: number }): { width: number; height: number } {
  let width = requested.width ?? layer.width;
  let height = requested.height ?? layer.height;
  if (layer.aspectRatioLocked && (requested.width !== undefined || requested.height !== undefined)) {
    const ratio = layer.width / layer.height;
    const clampDimension = (value: number) => Math.max(0.01, Math.min(2, value));
    width = clampDimension(width); height = clampDimension(height);
    if (requested.width !== undefined && requested.height === undefined) height = width / ratio;
    else if (requested.height !== undefined && requested.width === undefined) width = height * ratio;
    else if (requested.width !== undefined && requested.height !== undefined) {
      const widthChange = Math.abs(width - layer.width) / layer.width;
      const heightChange = Math.abs(height - layer.height) / layer.height;
      if (widthChange >= heightChange) height = width / ratio;
      else width = height * ratio;
    }
    const minScale = Math.max(0.01 / width, 0.01 / height);
    const maxScale = Math.min(2 / width, 2 / height);
    const scale = Math.max(minScale, Math.min(1, maxScale));
    width *= scale; height *= scale;
  }
  return { width, height };
}

/** Moves one layer while preserving the relative order of every other layer. */
export function moveCompositionLayer<T>(layers: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex) || fromIndex < 0 || fromIndex >= layers.length || toIndex < 0 || toIndex >= layers.length || fromIndex === toIndex) return [...layers];
  const result = [...layers];
  const [moved] = result.splice(fromIndex, 1);
  result.splice(toIndex, 0, moved!);
  return result;
}

type Search = Record<string, string | string[] | undefined>;

/**
 * Builds the raw candidate settings from flat form/query fields. `onBadNumber` decides what a non-numeric value becomes:
 * the preview uses a default (and reports the problem); saving uses NaN so the strict parser refuses it.
 */
export function editorCandidateFromFields(get: (key: string) => string | undefined, onBadNumber: (label: string, fallback: number) => number): unknown {
  const number = (key: string, fallback: number, label: string): number => {
    const v = get(key); if (v === undefined || v === "") return fallback;
    const n = Number(v); return Number.isFinite(n) ? n : onBadNumber(label, fallback);
  };
  const d = DEFAULT_EDITING_SETTINGS; const logoMedia = get("logoMedia"); const bg = get("bg") ?? d.background.kind;
  return {
    aspect: get("aspect") ?? d.aspect,
    background: bg === "solid" ? { kind: "solid", colorHex: get("bgColor") ?? "#000000" } : bg === "image" ? { kind: "image", mediaId: get("bgImage") ?? "" } : { kind: "blur", strength: number("blur", 20, "Blur strength") },
    zoom: number("zoom", d.zoom, "Zoom"), offsetX: number("offsetX", 0, "Horizontal position"), offsetY: number("offsetY", 0, "Vertical position"),
    trim: { startSeconds: number("trimStart", d.trim.startSeconds, "Trim start time"), endSeconds: get("trimEnd") === undefined || get("trimEnd") === "" ? d.trim.endSeconds : number("trimEnd", 0, "Trim end time") },
    border: { thicknessPx: number("borderPx", 0, "Border thickness"), colorHex: get("borderColor") ?? "#ffffff" },
    logo: logoMedia ? { mediaId: logoMedia, widthFraction: number("logoWidth", 0.2, "Logo width"), centerX: number("logoX", 0.85, "Logo horizontal position"), centerY: number("logoY", 0.1, "Logo vertical position"), opacity: number("logoOpacity", 1, "Logo opacity") } : null,
    ...(get("layers") ? { layers: (() => { try { const parsed: unknown = JSON.parse(get("layers")!); return parsed; } catch { return null; } })() } : {}),
  };
}

/** Reads the editor's form fields from a query string. Bad values are reported and replaced by the defaults. */
export function parseEditorQuery(search: Search | undefined): { settings: EditingSettings; problems: string[] } {
  if (!search) return { settings: DEFAULT_EDITING_SETTINGS, problems: [] };
  const problems: string[] = [];
  const candidate = editorCandidateFromFields((k) => { const v = search[k]; return typeof v === "string" ? v : undefined; }, (label, fallback) => { problems.push(`${label} must be a number.`); return fallback; });
  const parsed = parseEditingSettings(candidate);
  return parsed.ok ? { settings: parsed.settings, problems } : { settings: DEFAULT_EDITING_SETTINGS, problems: [...problems, ...parsed.problems] };
}
