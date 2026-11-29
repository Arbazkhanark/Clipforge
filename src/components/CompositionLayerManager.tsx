"use client";

import { useEffect, useState } from "react";
import { moveCompositionLayer, resizeCompositionLayer, type CompositionLayer } from "../lib/domain/editing-settings.ts";
import type { MediaCard } from "../server/queries.ts";

const nextId = (): string => globalThis.crypto?.randomUUID?.().replaceAll("-", "").slice(0, 24) ?? `layer-${Date.now()}`;

export function CompositionLayerManager({ initialLayers, sourceId, assets, formId }: {
  initialLayers: CompositionLayer[]; sourceId: string; assets: MediaCard[]; formId: string;
}) {
  const [layers, setLayers] = useState(initialLayers);
  const [selectedId, setSelectedId] = useState(initialLayers[0]?.id ?? "main-source");
  const selected = layers.find((layer) => layer.id === selectedId) ?? layers[0];
  useEffect(() => {
    const form = document.getElementById(formId) as HTMLFormElement | null;
    const input = form?.elements.namedItem("layers");
    if (!(input instanceof HTMLInputElement)) return;
    const sync = () => { try { const value: unknown = JSON.parse(input.value); if (Array.isArray(value)) setLayers(value as CompositionLayer[]); } catch { /* invalid text stays visible to server validation */ } };
    input.addEventListener("input", sync);
    return () => input.removeEventListener("input", sync);
  }, [formId]);
  const update = (id: string, change: Partial<CompositionLayer>) => {
    const form = document.getElementById(formId) as HTMLFormElement | null;
    const input = form?.elements.namedItem("layers");
    setLayers((current) => {
      const next = current.map((layer) => {
        if (layer.id !== id) return layer;
        const size = resizeCompositionLayer(layer, { ...(change.width !== undefined ? { width: change.width } : {}), ...(change.height !== undefined ? { height: change.height } : {}) });
        return { ...layer, ...change, ...size, border: change.border ? { ...layer.border, ...change.border } : layer.border };
      });
      if (input instanceof HTMLInputElement) { input.value = JSON.stringify(next); input.dispatchEvent(new Event("input", { bubbles: true })); input.dispatchEvent(new Event("change", { bubbles: true })); }
      return next;
    });
  };
  const add = (mediaId: string) => {
    const asset = assets.find((item) => item.id === mediaId);
    if (!asset || layers.length >= 12) return;
    const kind = asset.mimeType === "image/gif" ? "gif" : asset.kind;
    const layer: CompositionLayer = {
      id: nextId(), mediaId: asset.id, name: asset.title, kind, role: "overlay",
      x: 0.72, y: 0.72, width: 0.32, height: 0.32, opacity: 1, fit: "contain", visible: true, locked: false,
      border: { thicknessPx: 0, colorHex: "#ffffff" },
    };
    const form = document.getElementById(formId) as HTMLFormElement | null;
    const input = form?.elements.namedItem("layers");
    const next = [...layers, layer]; setLayers(next); setSelectedId(layer.id);
    if (input instanceof HTMLInputElement) { input.value = JSON.stringify(next); input.dispatchEvent(new Event("input", { bubbles: true })); input.dispatchEvent(new Event("change", { bubbles: true })); }
  };
  const reorder = (index: number, target: number) => {
    if (target < 0 || target >= layers.length) return;
    const next = moveCompositionLayer(layers, index, target);
    const form = document.getElementById(formId) as HTMLFormElement | null;
    const input = form?.elements.namedItem("layers");
    setLayers(next);
    if (input instanceof HTMLInputElement) { input.value = JSON.stringify(next); input.dispatchEvent(new Event("input", { bubbles: true })); input.dispatchEvent(new Event("change", { bubbles: true })); }
  };
  const remove = (id: string) => {
    if (layers.find((layer) => layer.id === id)?.role === "main") return;
    const next = layers.filter((layer) => layer.id !== id);
    const form = document.getElementById(formId) as HTMLFormElement | null;
    const input = form?.elements.namedItem("layers");
    setLayers(next); setSelectedId(next[0]?.id ?? "main-source");
    if (input instanceof HTMLInputElement) { input.value = JSON.stringify(next); input.dispatchEvent(new Event("input", { bubbles: true })); input.dispatchEvent(new Event("change", { bubbles: true })); }
  };
  const duplicate = (layer: CompositionLayer) => {
    if (layer.role === "main" || layers.length >= 12) return;
    const copy = { ...layer, id: nextId(), name: `${layer.name} copy`, x: Math.min(1, layer.x + 0.04), y: Math.min(1, layer.y + 0.04), border: { ...layer.border } };
    const next = [...layers, copy]; setLayers(next); setSelectedId(copy.id);
    const form = document.getElementById(formId) as HTMLFormElement | null;
    const input = form?.elements.namedItem("layers");
    if (input instanceof HTMLInputElement) { input.value = JSON.stringify(next); input.dispatchEvent(new Event("input", { bubbles: true })); input.dispatchEvent(new Event("change", { bubbles: true })); }
  };

  return <section className="composition-panel" aria-labelledby="composition-heading">
    <input type="hidden" name="layers" value={JSON.stringify(layers)} readOnly />
    <input type="hidden" name="selectedLayer" value={selected?.id ?? "main-source"} readOnly />
    <header className="composition-panel-header"><p id="composition-heading">Add and arrange video, image, GIF and logo layers.</p><span className="badge" aria-label={`${layers.length} of 12 layers`}>{layers.length}/12</span></header>
    <label className="editor-control">Add from Media Library<select aria-label="Add media layer" value="" onChange={(event: { currentTarget: HTMLSelectElement }) => { add(event.currentTarget.value); event.currentTarget.value = ""; }} disabled={layers.length >= 12}><option value="">Choose an asset…</option>{assets.filter((asset) => asset.id !== sourceId && asset.status === "active").map((asset) => <option key={asset.id} value={asset.id}>{asset.kind === "video" ? "Video" : asset.mimeType === "image/gif" ? "GIF" : "Image"} · {asset.title}</option>)}</select></label>
    <ol className="composition-layer-list">{layers.map((layer, index) => {
      const asset = assets.find((item) => item.id === layer.mediaId);
      const thumbnail = asset?.kind === "image" ? `/api/media/file?id=${encodeURIComponent(asset.id)}&variant=preview` : asset?.hasThumbnail ? `/api/media/file?id=${encodeURIComponent(asset.id)}&variant=thumbnail` : null;
      return <li key={layer.id} className={`composition-layer-card${selected?.id === layer.id ? " is-selected" : ""}`}>
        <div className="composition-layer-card-header">
          <button type="button" className="composition-layer-select" aria-pressed={selected?.id === layer.id} onClick={() => setSelectedId(layer.id)}>
            <span className="composition-layer-thumbnail" aria-hidden="true">{thumbnail ? <img src={thumbnail} alt="" onError={(event: { currentTarget: HTMLImageElement }) => { event.currentTarget.hidden = true; }} /> : layer.kind === "video" ? "▶" : layer.kind === "gif" ? "GIF" : "▧"}</span>
            <span className="composition-layer-title"><strong title={layer.name}>{layer.name}</strong><small>{layer.role === "main" ? "Main video" : layer.role === "background" ? "Background" : layer.role === "logo" ? "Logo / branding" : "Overlay"} · {layer.kind.toUpperCase()}</small></span>
          </button>
          <div className="composition-layer-tools" aria-label={`${layer.name} controls`}>
            <button type="button" className="composition-tool-toggle" aria-label={`${layer.visible ? "Hide" : "Show"} ${layer.name}`} aria-pressed={layer.visible} title={layer.visible ? "Hide layer" : "Show layer"} onClick={() => update(layer.id, { visible: !layer.visible })}>{layer.visible ? "◉ Visible" : "○ Hidden"}</button>
            <button type="button" className="composition-tool-toggle" aria-label={`${layer.locked ? "Unlock" : "Lock"} ${layer.name}`} aria-pressed={layer.locked} title={layer.locked ? "Unlock layer" : "Lock layer"} onClick={() => update(layer.id, { locked: !layer.locked })}>{layer.locked ? "🔒 Locked" : "◇ Lock"}</button>
            <button type="button" className="composition-tool-icon" aria-label={`Duplicate ${layer.name}`} title="Duplicate layer" disabled={layer.role === "main" || layers.length >= 12} onClick={() => duplicate(layer)}>Duplicate</button>
            <button type="button" className="composition-tool-icon composition-tool-delete" aria-label={`Delete ${layer.name}`} title="Delete layer" disabled={layer.role === "main"} onClick={() => remove(layer.id)}>Delete</button>
          </div>
        </div>
        <div className="composition-layer-order">
          <span className="composition-layer-order-label">Stack order</span>
          <div className="composition-layer-order-controls">
            <button type="button" aria-label={`Send ${layer.name} to back`} title="Send to back" disabled={index === 0} onClick={() => reorder(index, 0)}>To back</button>
            <button type="button" aria-label={`Move ${layer.name} down`} title="Move down one layer" disabled={index === 0} onClick={() => reorder(index, index - 1)}>Down</button>
            <button type="button" aria-label={`Move ${layer.name} up`} title="Move up one layer" disabled={index === layers.length - 1} onClick={() => reorder(index, index + 1)}>Up</button>
            <button type="button" aria-label={`Bring ${layer.name} to front`} title="Bring to front" disabled={index === layers.length - 1} onClick={() => reorder(index, layers.length - 1)}>To front</button>
          </div>
        </div>
      </li>})}</ol>
    {selected && <fieldset className="composition-inspector"><legend>Layer settings</legend>
      <div className="editor-control"><label htmlFor="layer-name">Layer name</label><input id="layer-name" value={selected.name} maxLength={80} disabled={selected.locked} onChange={(event: { currentTarget: HTMLInputElement }) => update(selected.id, { name: event.currentTarget.value })} /></div>
      <div className="editor-two-column"><label className="editor-control">Stack role<select value={selected.role} disabled={selected.role === "main" || selected.locked} onChange={(event: { currentTarget: HTMLSelectElement }) => update(selected.id, { role: event.currentTarget.value as CompositionLayer["role"] })}><option value="background">Background media</option><option value="overlay">Overlay</option><option value="logo">Logo / branding</option>{selected.role === "main" && <option value="main">Main video</option>}</select></label><label className="editor-control">Fit<select value={selected.fit} disabled={selected.locked} onChange={(event: { currentTarget: HTMLSelectElement }) => update(selected.id, { fit: event.currentTarget.value as CompositionLayer["fit"] })}><option value="contain">Contain</option><option value="cover">Cover</option></select></label></div>
      {selected.role !== "main" && <label className="editor-control">Replace layer media<select aria-label="Replace layer media" value={selected.mediaId} disabled={selected.locked} onChange={(event: { currentTarget: HTMLSelectElement }) => { const asset = assets.find((item) => item.id === event.currentTarget.value); if (asset) update(selected.id, { mediaId: asset.id, kind: asset.mimeType === "image/gif" ? "gif" : asset.kind, name: asset.title }); }}><option value={selected.mediaId}>{selected.name}</option>{assets.filter((asset) => asset.id !== sourceId && asset.status === "active" && asset.id !== selected.mediaId).map((asset) => <option key={asset.id} value={asset.id}>{asset.kind === "video" ? "Video" : asset.mimeType === "image/gif" ? "GIF" : "Image"} · {asset.title}</option>)}</select></label>}
      <label className="editor-control"><input type="checkbox" checked={selected.aspectRatioLocked ?? false} disabled={selected.locked} onChange={(event: { currentTarget: HTMLInputElement }) => update(selected.id, { aspectRatioLocked: event.currentTarget.checked })} /> Lock width/height ratio</label>
      <div className="editor-control-grid">{([["x", "Center X"], ["y", "Center Y"], ["width", "Width"], ["height", "Height"], ["opacity", "Opacity"]] as const).map(([key, label]) => <label className="editor-control" key={key}>{label}<input type="number" min={key === "width" || key === "height" ? 0.01 : 0} max={key === "width" || key === "height" ? 2 : 1} step="0.01" value={selected[key]} disabled={selected.locked} onChange={(event: { currentTarget: HTMLInputElement }) => update(selected.id, { [key]: Number(event.currentTarget.value) })} /></label>)}</div>
      <div className="editor-two-column"><label className="editor-control">Border thickness<input type="number" min={0} max={40} step={1} value={selected.border.thicknessPx} disabled={selected.locked} onChange={(event: { currentTarget: HTMLInputElement }) => update(selected.id, { border: { ...selected.border, thicknessPx: Number(event.currentTarget.value) } })} /></label><label className="editor-control">Border colour<input type="color" value={selected.border.colorHex} disabled={selected.locked} onChange={(event: { currentTarget: HTMLInputElement }) => update(selected.id, { border: { ...selected.border, colorHex: event.currentTarget.value } })} /></label></div>
    </fieldset>}
    <p className="editor-help-text">Select a layer, then drag it on the preview to position it. Hidden and locked states are saved with the composition.</p>
  </section>;
}
