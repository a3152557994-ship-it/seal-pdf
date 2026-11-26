import * as pdfjsLib from "./vendor/pdf.min.mjs";
import * as PDFLibModule from "./vendor/pdf-lib.esm.min.js";
import {
  PRODUCT_SLUG,
  SUPPORT_QQ,
  SUPPORT_EMAIL_QQ,
  SUPPORT_EMAIL_GMAIL,
  buildOrderCommand,
  extractTransparentSignature,
  smoothSignatureStrokes,
  renderSealToContext,
  computePerforationSlices,
  createVectorContractSamplePdf,
  stampContractPdfWithPdfLib,
  verifyLicenseToken,
} from "./seal-engine.js";

const PDFLib = globalThis.PDFLib || PDFLibModule;
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdf.worker.min.mjs", import.meta.url).toString();
const CMAP_URL = new URL("./vendor/cmaps/", import.meta.url).toString();

const STORAGE_KEY = "seal_pdf_opc1_token";

let isPro = false;
let selectedPlan = "single"; // 'single' | 'all_access'
let activeSigMode = "photo"; // 'photo' | 'pad'
let activePageIdx = 2;

// Canvases
const rawSigCanvas = document.getElementById("rawSigCanvas");
const cleanSigCanvas = document.getElementById("cleanSigCanvas");
const padCanvas = document.getElementById("padCanvas");
const sealPreviewCanvas = document.getElementById("sealPreviewCanvas");
const contractStageCanvas = document.getElementById("contractStageCanvas");

// Offscreen 300DPI+ seal canvas (900x900)
const hiSealCanvas = document.createElement("canvas");
hiSealCanvas.width = 900;
hiSealCanvas.height = 900;

/**
 * Each entry in `contractPages`:
 * {
 *   kind: 'pdf' | 'image',
 *   pdfBytes?: Uint8Array,
 *   pageIndex?: number,
 *   imageBytes?: Uint8Array,
 *   mimeType?: string,
 *   widthPx: number,
 *   heightPx: number,
 *   ptWidth: number,
 *   ptHeight: number,
 *   previewCanvas: HTMLCanvasElement,
 *   label: string
 * }
 */
let contractPages = [];

// Normalized overlay coordinates (0..1 relative to page width & height) so any PDF page dimension scales accurately
const overlays = {
  sig: { enabled: true, pageIndex: 2, xRatio: 0.58, yRatio: 0.785, widthRatio: 0.25, heightRatio: 0.08 },
  seal: { enabled: true, pageIndex: 2, xRatio: 0.64, yRatio: 0.72, widthRatio: 0.205, heightRatio: 0.145 },
};

function dataUrlToUint8Array(dataUrl) {
  const b64 = dataUrl.split(",")[1];
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

async function copyTextWithFeedback(text, label) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  const fb = document.getElementById("copyFeedbackMsg");
  if (fb) {
    fb.textContent = `✅ 已复制${label}：${text}`;
  }
}

// ---- 1. Shadowed Camera Signature Synthesis & True-Alpha Extraction ----

function generateShadowedPaperSample() {
  const ctx = rawSigCanvas.getContext("2d");
  const w = rawSigCanvas.width;
  const h = rawSigCanvas.height;

  const img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const p = (y * w + x) * 4;
      const gx = x / w;
      const gy = y / h;
      const vignette = Math.hypot(gx - 0.82, gy - 0.85);
      const baseLum = Math.round(236 - gx * 68 - gy * 44 + Math.sin(x * 0.17) * 2 + (vignette < 0.45 ? -16 : 0));
      img.data[p] = Math.min(250, baseLum + 3);
      img.data[p + 1] = baseLum;
      img.data[p + 2] = Math.max(95, baseLum - 6);
      img.data[p + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  ctx.save();
  ctx.strokeStyle = "#262930";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  ctx.lineWidth = 5.2;
  ctx.beginPath();
  ctx.moveTo(54, 108);
  ctx.bezierCurveTo(85, 42, 118, 48, 108, 122);
  ctx.bezierCurveTo(104, 92, 146, 62, 168, 96);
  ctx.stroke();

  ctx.lineWidth = 4.5;
  ctx.beginPath();
  ctx.moveTo(182, 86);
  ctx.bezierCurveTo(215, 46, 245, 128, 272, 68);
  ctx.bezierCurveTo(286, 48, 305, 118, 338, 82);
  ctx.stroke();

  ctx.lineWidth = 3.2;
  ctx.beginPath();
  ctx.moveTo(72, 134);
  ctx.quadraticCurveTo(205, 114, 344, 126);
  ctx.stroke();
  ctx.restore();

  runSignatureExtraction();
}

function runSignatureExtraction() {
  const rawCtx = rawSigCanvas.getContext("2d");
  const cleanCtx = cleanSigCanvas.getContext("2d");
  const w = rawSigCanvas.width;
  const h = rawSigCanvas.height;
  const src = rawCtx.getImageData(0, 0, w, h);

  const inkColor = document.getElementById("inkColorSelect").value;
  const shadowThreshold = Number(document.getElementById("shadowThresholdRange").value || 20);
  document.getElementById("thresholdVal").textContent = String(shadowThreshold);

  const res = extractTransparentSignature(src.data, w, h, {
    inkColor,
    shadowThreshold,
    inkSolidThreshold: shadowThreshold + 26,
  });

  const outImg = new ImageData(res.rgba, w, h);
  cleanCtx.clearRect(0, 0, w, h);
  cleanCtx.putImageData(outImg, 0, 0);

  document.getElementById("sigStatsText").textContent =
    `✅ 局部自适应去灰底完成：背景纯透明占比 ${(res.transparencyRatio * 100).toFixed(1)}%（Alpha=0），有效笔迹像素 ${res.inkPixelCount} 个`;

  renderContractStage();
}

document.getElementById("sigPhotoInput").addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const img = new Image();
  img.onload = () => {
    const ctx = rawSigCanvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, rawSigCanvas.width, rawSigCanvas.height);
    const scale = Math.min(rawSigCanvas.width / img.width, rawSigCanvas.height / img.height);
    const dw = img.width * scale;
    const dh = img.height * scale;
    ctx.drawImage(img, (rawSigCanvas.width - dw) / 2, (rawSigCanvas.height - dh) / 2, dw, dh);
    runSignatureExtraction();
    URL.revokeObjectURL(img.src);
  };
  img.src = URL.createObjectURL(file);
});

document.getElementById("loadShadowDemoBtn").addEventListener("click", generateShadowedPaperSample);
document.getElementById("inkColorSelect").addEventListener("change", () => {
  runSignatureExtraction();
  redrawPadStrokes();
});
document.getElementById("shadowThresholdRange").addEventListener("input", runSignatureExtraction);

// ---- 2. Pressure-Sensitive Trackpad / Apple Pencil Signature Pad ----

let padStrokes = [];
let currentStroke = null;

function getPadInkHex() {
  const mode = document.getElementById("inkColorSelect").value;
  if (mode === "blue") return "#0f3d91";
  if (mode === "red") return "#c81e1e";
  return "#111827";
}

function redrawPadStrokes() {
  const ctx = padCanvas.getContext("2d");
  ctx.clearRect(0, 0, padCanvas.width, padCanvas.height);
  ctx.strokeStyle = getPadInkHex();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  for (const pts of padStrokes) {
    const segs = smoothSignatureStrokes(pts, { minWidth: 2.4, maxWidth: 8.2 });
    for (const seg of segs) {
      ctx.lineWidth = seg.width;
      ctx.beginPath();
      ctx.moveTo(seg.x0, seg.y0);
      ctx.quadraticCurveTo(seg.cx, seg.cy, seg.x1, seg.y1);
      ctx.stroke();
    }
  }
}

function getCanvasCoords(canvas, evt) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((evt.clientX - rect.left) * canvas.width) / rect.width,
    y: ((evt.clientY - rect.top) * canvas.height) / rect.height,
    pressure: evt.pressure || 0.5,
    time: performance.now(),
  };
}

padCanvas.addEventListener("pointerdown", (e) => {
  padCanvas.setPointerCapture(e.pointerId);
  currentStroke = [getCanvasCoords(padCanvas, e)];
  padStrokes.push(currentStroke);
  redrawPadStrokes();
});
padCanvas.addEventListener("pointermove", (e) => {
  if (!currentStroke) return;
  currentStroke.push(getCanvasCoords(padCanvas, e));
  redrawPadStrokes();
});
padCanvas.addEventListener("pointerup", () => {
  currentStroke = null;
  renderContractStage();
});

document.getElementById("clearPadBtn").addEventListener("click", () => {
  padStrokes = [];
  redrawPadStrokes();
  renderContractStage();
});

document.getElementById("tabPhotoBtn").addEventListener("click", () => {
  activeSigMode = "photo";
  document.getElementById("tabPhotoBtn").classList.add("active");
  document.getElementById("tabPadBtn").classList.remove("active");
  document.getElementById("photoModeBox").hidden = false;
  document.getElementById("padModeBox").hidden = true;
  renderContractStage();
});

document.getElementById("tabPadBtn").addEventListener("click", () => {
  activeSigMode = "pad";
  document.getElementById("tabPadBtn").classList.add("active");
  document.getElementById("tabPhotoBtn").classList.remove("active");
  document.getElementById("padModeBox").hidden = false;
  document.getElementById("photoModeBox").hidden = true;
  if (padStrokes.length === 0) {
    padStrokes.push([
      { x: 150, y: 165, pressure: 0.4, time: 0 },
      { x: 240, y: 78, pressure: 0.78, time: 25 },
      { x: 310, y: 190, pressure: 0.6, time: 50 },
      { x: 420, y: 102, pressure: 0.82, time: 80 },
      { x: 560, y: 155, pressure: 0.35, time: 115 },
    ]);
    redrawPadStrokes();
  }
  renderContractStage();
});

function getActiveSignatureCanvas() {
  return activeSigMode === "pad" ? padCanvas : cleanSigCanvas;
}

document.getElementById("downloadSigPngBtn").addEventListener("click", () => {
  const srcCanvas = getActiveSignatureCanvas();
  const a = document.createElement("a");
  a.href = srcCanvas.toDataURL("image/png");
  a.download = "transparent-signature-alpha.png";
  a.click();
});

document.getElementById("sendSigToContractBtn").addEventListener("click", () => {
  overlays.sig.enabled = true;
  overlays.sig.pageIndex = activePageIdx;
  renderContractStage();
  document.getElementById("contractStudio").scrollIntoView({ behavior: "smooth" });
});

// ---- 3. Compliant 300DPI Seal Designer (900x900) ----

function refreshSealCanvas() {
  const shape = document.getElementById("sealShape").value;
  const mainText = document.getElementById("sealMainText").value.trim() || "星辰数字工作室内部测试";
  const subText = document.getElementById("sealSubText").value.trim();
  const codeText = document.getElementById("sealCodeText").value.trim();
  const noisePct = Number(document.getElementById("sealNoiseRange").value || 24);
  const angleDeg = Number(document.getElementById("sealAngleRange").value || -6);

  document.getElementById("noiseVal").textContent = `${noisePct}%`;
  document.getElementById("angleVal").textContent = `${angleDeg}°`;

  const hiCtx = hiSealCanvas.getContext("2d");
  renderSealToContext(hiCtx, {
    size: hiSealCanvas.width,
    shape,
    mainText,
    subText,
    codeText,
    noiseIntensity: noisePct / 100,
    rotationDeg: angleDeg,
  });

  const prevCtx = sealPreviewCanvas.getContext("2d");
  prevCtx.clearRect(0, 0, sealPreviewCanvas.width, sealPreviewCanvas.height);
  prevCtx.drawImage(hiSealCanvas, 0, 0, sealPreviewCanvas.width, sealPreviewCanvas.height);

  renderPerforationStrip();
  renderContractStage();
}

["sealShape", "sealMainText", "sealSubText", "sealCodeText", "sealNoiseRange", "sealAngleRange"].forEach((id) => {
  document.getElementById(id).addEventListener("input", refreshSealCanvas);
});

document.getElementById("applySealOnPageBtn").addEventListener("click", () => {
  overlays.seal.enabled = true;
  overlays.seal.pageIndex = activePageIdx;
  // Keep square/circular seal visually circular/square regardless of page aspect ratio
  const pg = contractPages[activePageIdx];
  if (pg) {
    overlays.seal.heightRatio = 0.145;
    overlays.seal.widthRatio = (overlays.seal.heightRatio * pg.ptHeight) / pg.ptWidth;
  }
  renderContractStage();
  document.getElementById("contractStudio").scrollIntoView({ behavior: "smooth" });
});

document.getElementById("applyPerforationBtn").addEventListener("click", () => {
  document.getElementById("enablePerforationToggle").checked = true;
  renderPerforationStrip();
  renderContractStage();
  document.getElementById("contractStudio").scrollIntoView({ behavior: "smooth" });
});

// ---- 4. Real PDF Contract Loader (pdf.js High-DPI Preview + pdf-lib Lossless Vector Export) ----

async function renderPdfBytesToContractPages(pdfBytes, sourceTitle = "合同.pdf") {
  const loadingTask = pdfjsLib.getDocument({
    data: pdfBytes.slice(),
    cMapUrl: CMAP_URL,
    cMapPacked: true,
    useSystemFonts: true,
  });
  const pdfDoc = await loadingTask.promise;
  const pages = [];

  for (let i = 1; i <= pdfDoc.numPages; i += 1) {
    const page = await pdfDoc.getPage(i);
    const vp1 = page.getViewport({ scale: 1 });
    // High-DPI 2.5x render capped safely at 2200px width for crisp Retina clarity & low iOS memory
    const renderScale = Math.min(2.5, Math.max(1.8, 1780 / Math.max(1, vp1.width)));
    const vp = page.getViewport({ scale: renderScale });

    const c = document.createElement("canvas");
    c.width = Math.round(vp.width);
    c.height = Math.round(vp.height);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, c.width, c.height);

    await page.render({ canvasContext: ctx, viewport: vp }).promise;

    pages.push({
      kind: "pdf",
      pdfBytes,
      pageIndex: i - 1,
      widthPx: c.width,
      heightPx: c.height,
      ptWidth: vp1.width,
      ptHeight: vp1.height,
      previewCanvas: c,
      label: `${sourceTitle} (第 ${i}/${pdfDoc.numPages} 页)`,
    });
  }
  return pages;
}

async function loadImageFileToContractPage(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const c = await new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      // Preserve crisp original image resolution up to 2480x3508 (300DPI A4) instead of locking to 90DPI!
      const maxDim = 2600;
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const out = document.createElement("canvas");
      out.width = Math.max(1, Math.round(img.width * scale));
      out.height = Math.max(1, Math.round(img.height * scale));
      const ctx = out.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, out.width, out.height);
      ctx.drawImage(img, 0, 0, out.width, out.height);
      URL.revokeObjectURL(img.src);
      resolve(out);
    };
    img.onerror = () => {
      URL.revokeObjectURL(img.src);
      reject(new Error(`图片加载失败: ${file.name}`));
    };
    img.src = URL.createObjectURL(file);
  });

  const mimeType = file.type === "image/jpeg" ? "image/jpeg" : "image/png";
  const imageBytes = mimeType === "image/jpeg"
    ? buf
    : dataUrlToUint8Array(c.toDataURL("image/png"));
  const ptWidth = 595.28;
  const ptHeight = Math.round((ptWidth * (c.height / c.width)) * 100) / 100;

  return {
    kind: "image",
    imageBytes,
    mimeType,
    widthPx: c.width,
    heightPx: c.height,
    ptWidth,
    ptHeight,
    previewCanvas: c,
    label: file.name,
  };
}

function updateDocBanner(summaryText) {
  const banner = document.getElementById("docSourceBanner");
  if (banner) {
    banner.innerHTML = summaryText;
  }
}

async function buildSampleContractPages() {
  const samplePdfBytes = await createVectorContractSamplePdf(PDFLib);
  contractPages = await renderPdfBytesToContractPages(samplePdfBytes, "技术服务协议样张.pdf");
  activePageIdx = contractPages.length - 1;
  overlays.sig.pageIndex = activePageIdx;
  overlays.seal.pageIndex = activePageIdx;
  const pg = contractPages[activePageIdx];
  overlays.seal.heightRatio = 0.145;
  overlays.seal.widthRatio = (overlays.seal.heightRatio * pg.ptHeight) / pg.ptWidth;

  updateDocBanner(
    `📄 当前合同：<strong>3 页真实矢量 PDF 合同样张 (${pg.ptWidth.toFixed(1)} × ${pg.ptHeight.toFixed(1)} pt · 预览分辨率 ${pg.widthPx}×${pg.heightPx}px)</strong> · 可直接拖入您的真实 <code>.pdf</code> 合同`
  );
  rebuildPageTabs();
  renderPerforationStrip();
  renderContractStage();
}

async function handleContractFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  updateDocBanner("⏳ 正在使用本地 pdf.js 高清引擎解析合同页面，请稍候...");
  const loadedPages = [];
  let pdfFileCount = 0;
  let imgFileCount = 0;

  for (const file of files) {
    const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
    if (isPdf) {
      pdfFileCount += 1;
      const pdfBytes = new Uint8Array(await file.arrayBuffer());
      const pages = await renderPdfBytesToContractPages(pdfBytes, file.name);
      loadedPages.push(...pages);
    } else if (file.type.startsWith("image/") || /\.(png|jpe?g|webp|bmp)$/i.test(file.name)) {
      imgFileCount += 1;
      const imgPage = await loadImageFileToContractPage(file);
      loadedPages.push(imgPage);
    }
  }

  if (!loadedPages.length) {
    updateDocBanner("⚠️ 未识别到有效的 .pdf 或图片文件，请选择标准 PDF 合同或 PNG/JPG 图片。");
    return;
  }

  contractPages = loadedPages;
  activePageIdx = contractPages.length - 1;
  overlays.sig.pageIndex = activePageIdx;
  overlays.seal.pageIndex = activePageIdx;
  const lastPg = contractPages[activePageIdx];
  overlays.seal.heightRatio = 0.145;
  overlays.seal.widthRatio = (overlays.seal.heightRatio * lastPg.ptHeight) / lastPg.ptWidth;

  const modeTag = pdfFileCount > 0
    ? `真实矢量 PDF 原件（${pdfFileCount} 份 PDF，共 ${contractPages.length} 页 · 导出时 100% 保留原始矢量文字）`
    : `高清图片合同（共 ${imgFileCount} 页 · 300DPI 高清 PDF 合成）`;
  updateDocBanner(`✅ 已加载：<strong>${modeTag}</strong> · 当前页尺寸 ${lastPg.ptWidth.toFixed(1)}×${lastPg.ptHeight.toFixed(1)} pt`);

  rebuildPageTabs();
  renderPerforationStrip();
  renderContractStage();
}

function rebuildPageTabs() {
  const wrap = document.getElementById("contractPageTabs");
  wrap.innerHTML = "";
  contractPages.forEach((pg, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = idx === activePageIdx ? "btn-secondary btn-sm active" : "btn-secondary btn-sm";
    btn.textContent = `第 ${idx + 1} / ${contractPages.length} 页 (${pg.kind === "pdf" ? "矢量PDF" : "高清图"})`;
    btn.addEventListener("click", () => {
      activePageIdx = idx;
      rebuildPageTabs();
      renderContractStage();
    });
    wrap.appendChild(btn);
  });
}

function renderPerforationStrip() {
  const strip = document.getElementById("sliceStripPreview");
  strip.innerHTML = "";
  const enabled = document.getElementById("enablePerforationToggle").checked;
  if (!enabled || contractPages.length < 2) return;

  const slices = computePerforationSlices(hiSealCanvas.width, hiSealCanvas.height, contractPages.length, {
    pageWidth: 1240,
    pageHeight: 1754,
    targetSealHeight: Math.round(1754 * 0.145),
    verticalRatio: Number(document.getElementById("perfVerticalRange").value || 52) / 100,
  });

  slices.forEach((s) => {
    const item = document.createElement("div");
    item.className = "slice-item";
    const mini = document.createElement("canvas");
    mini.width = Math.max(14, Math.round(s.srcWidth * 0.09));
    mini.height = Math.round(s.srcHeight * 0.09);
    mini.getContext("2d").drawImage(
      hiSealCanvas,
      s.srcX,
      0,
      s.srcWidth,
      s.srcHeight,
      0,
      0,
      mini.width,
      mini.height
    );
    const label = document.createElement("span");
    label.innerHTML = `<strong>第 ${s.pageNumber}/${s.totalPages} 页右缘骑缝</strong><br>300DPI 切片 ${s.srcWidth}px`;
    item.appendChild(mini);
    item.appendChild(label);
    strip.appendChild(item);
  });
}

function buildSlicePngBytesList(totalPages) {
  const slices = computePerforationSlices(hiSealCanvas.width, hiSealCanvas.height, totalPages);
  return slices.map((s) => {
    const c = document.createElement("canvas");
    c.width = s.srcWidth;
    c.height = s.srcHeight;
    c.getContext("2d").drawImage(
      hiSealCanvas,
      s.srcX,
      s.srcY,
      s.srcWidth,
      s.srcHeight,
      0,
      0,
      s.srcWidth,
      s.srcHeight
    );
    return dataUrlToUint8Array(c.toDataURL("image/png"));
  });
}

function composePageToCanvas(pageIndex, outCanvas, includePreviewWatermark) {
  const pageObj = contractPages[pageIndex];
  if (!pageObj) return;
  const baseCanvas = pageObj.previewCanvas;
  const W = baseCanvas.width;
  const H = baseCanvas.height;
  outCanvas.width = W;
  outCanvas.height = H;
  const ctx = outCanvas.getContext("2d");
  ctx.drawImage(baseCanvas, 0, 0);

  if (overlays.seal.enabled && overlays.seal.pageIndex === pageIndex) {
    ctx.drawImage(
      hiSealCanvas,
      overlays.seal.xRatio * W,
      overlays.seal.yRatio * H,
      overlays.seal.widthRatio * W,
      overlays.seal.heightRatio * H
    );
  }

  if (overlays.sig.enabled && overlays.sig.pageIndex === pageIndex) {
    ctx.drawImage(
      getActiveSignatureCanvas(),
      overlays.sig.xRatio * W,
      overlays.sig.yRatio * H,
      overlays.sig.widthRatio * W,
      overlays.sig.heightRatio * H
    );
  }

  if (document.getElementById("enablePerforationToggle").checked && contractPages.length >= 2) {
    const slices = computePerforationSlices(hiSealCanvas.width, hiSealCanvas.height, contractPages.length, {
      pageWidth: W,
      pageHeight: H,
      targetSealHeight: H * 0.145,
      verticalRatio: Number(document.getElementById("perfVerticalRange").value || 52) / 100,
    });
    const s = slices[pageIndex];
    if (s) {
      ctx.drawImage(
        hiSealCanvas,
        s.srcX,
        s.srcY,
        s.srcWidth,
        s.srcHeight,
        s.destXExact,
        s.destYExact,
        s.destWidthExact,
        s.destHeightExact
      );
    }
  }

  if (includePreviewWatermark) {
    ctx.save();
    ctx.fillStyle = "rgba(185, 28, 28, 0.15)";
    ctx.font = `bold ${Math.round(H * 0.021)}px -apple-system, PingFang SC, sans-serif`;
    ctx.translate(W - Math.round(W * 0.13), H / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = "center";
    ctx.fillText("骑缝预览模式 · 解锁 Pro (¥15) 导出无水印多页矢量 PDF", 0, 0);
    ctx.restore();
  }
}

function renderContractStage() {
  if (!contractPages.length) return;
  composePageToCanvas(
    activePageIdx,
    contractStageCanvas,
    !isPro && document.getElementById("enablePerforationToggle").checked && contractPages.length >= 2
  );
}

// Drag & Drop Signature / Main Seal on contractStageCanvas using normalized ratios
let dragTarget = null;
let dragOffset = { dxRatio: 0, dyRatio: 0 };

contractStageCanvas.addEventListener("pointerdown", (e) => {
  const pt = getCanvasCoords(contractStageCanvas, e);
  const rx = pt.x / contractStageCanvas.width;
  const ry = pt.y / contractStageCanvas.height;

  for (const key of ["sig", "seal"]) {
    const item = overlays[key];
    if (
      item.enabled &&
      item.pageIndex === activePageIdx &&
      rx >= item.xRatio &&
      rx <= item.xRatio + item.widthRatio &&
      ry >= item.yRatio &&
      ry <= item.yRatio + item.heightRatio
    ) {
      dragTarget = item;
      dragOffset = { dxRatio: rx - item.xRatio, dyRatio: ry - item.yRatio };
      contractStageCanvas.setPointerCapture(e.pointerId);
      break;
    }
  }
});

contractStageCanvas.addEventListener("pointermove", (e) => {
  if (!dragTarget) return;
  const pt = getCanvasCoords(contractStageCanvas, e);
  const rx = pt.x / contractStageCanvas.width;
  const ry = pt.y / contractStageCanvas.height;
  dragTarget.xRatio = Math.max(0, Math.min(1 - dragTarget.widthRatio, rx - dragOffset.dxRatio));
  dragTarget.yRatio = Math.max(0, Math.min(1 - dragTarget.heightRatio, ry - dragOffset.dyRatio));
  renderContractStage();
});

contractStageCanvas.addEventListener("pointerup", () => {
  dragTarget = null;
});

document.getElementById("enablePerforationToggle").addEventListener("change", () => {
  renderPerforationStrip();
  renderContractStage();
});
document.getElementById("perfVerticalRange").addEventListener("input", () => {
  renderPerforationStrip();
  renderContractStage();
});

document.getElementById("contractFilesInput").addEventListener("change", (e) => {
  handleContractFiles(e.target.files);
});

const dropStage = document.getElementById("contractDropStage");
dropStage.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropStage.classList.add("drag-active");
});
dropStage.addEventListener("dragleave", () => {
  dropStage.classList.remove("drag-active");
});
dropStage.addEventListener("drop", (e) => {
  e.preventDefault();
  dropStage.classList.remove("drag-active");
  if (e.dataTransfer?.files?.length) {
    handleContractFiles(e.dataTransfer.files);
  }
});

document.getElementById("resetSampleContractBtn").addEventListener("click", buildSampleContractPages);

// ---- 5. Free Single-Page Vector PDF / PNG & Pro Multi-Page Perforated Vector PDF Exports ----

function buildOverlayPayloads() {
  const mainSealPng = dataUrlToUint8Array(hiSealCanvas.toDataURL("image/png"));
  const sigPng = dataUrlToUint8Array(getActiveSignatureCanvas().toDataURL("image/png"));
  return {
    mainSeal: {
      ...overlays.seal,
      pngBytes: mainSealPng,
    },
    signature: {
      ...overlays.sig,
      pngBytes: sigPng,
    },
  };
}

function downloadPdfBytes(pdfBytes, fileName) {
  const blob = new Blob([pdfBytes], { type: "application/pdf" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

// Free single-page stamped vector PDF export (without multi-page Pro perforation)
document.getElementById("exportFreeSinglePdfBtn").addEventListener("click", async () => {
  if (!contractPages.length) return;
  const { mainSeal, signature } = buildOverlayPayloads();
  const pdfBytes = await stampContractPdfWithPdfLib(PDFLib, {
    pages: contractPages,
    onlyPageIndices: [activePageIdx],
    mainSeal,
    signature,
    perforation: { enabled: false },
  });
  downloadPdfBytes(pdfBytes, `contract-page-${activePageIdx + 1}-signed.pdf`);
});

document.getElementById("exportSinglePreviewBtn").addEventListener("click", () => {
  const a = document.createElement("a");
  a.href = contractStageCanvas.toDataURL("image/png");
  a.download = `contract-page-${activePageIdx + 1}-preview.png`;
  a.click();
});

document.getElementById("exportProPdfBtn").addEventListener("click", async () => {
  if (!isPro) {
    openCheckoutModal("single");
    return;
  }
  if (!contractPages.length) return;

  const perfEnabled = document.getElementById("enablePerforationToggle").checked && contractPages.length >= 2;
  const { mainSeal, signature } = buildOverlayPayloads();
  const slicePngBytesList = perfEnabled ? buildSlicePngBytesList(contractPages.length) : null;

  const pdfBytes = await stampContractPdfWithPdfLib(PDFLib, {
    pages: contractPages,
    mainSeal,
    signature,
    perforation: {
      enabled: perfEnabled,
      slicePngBytesList,
      sealWidth: hiSealCanvas.width,
      sealHeight: hiSealCanvas.height,
      sealHeightRatio: 0.145,
      verticalRatio: Number(document.getElementById("perfVerticalRange").value || 52) / 100,
    },
  });
  downloadPdfBytes(pdfBytes, `sealed-contract-${contractPages.length}pages-vector.pdf`);
});

document.getElementById("exportProPngZipBtn").addEventListener("click", () => {
  if (!isPro) {
    openCheckoutModal("single");
    return;
  }
  const tempCanvas = document.createElement("canvas");
  contractPages.forEach((_, idx) => {
    composePageToCanvas(idx, tempCanvas, false);
    const a = document.createElement("a");
    a.href = tempCanvas.toDataURL("image/png");
    a.download = `sealed-contract-page-${idx + 1}-hd.png`;
    a.click();
  });
});

// ---- 6. Unified Checkout Modal & Ed25519 License Activation ----

const checkoutModal = document.getElementById("checkoutModal");

function syncCheckoutPlanUI() {
  document.getElementById("planSingleCard").classList.toggle("active", selectedPlan === "single");
  document.getElementById("planAllAccessCard").classList.toggle("active", selectedPlan === "all_access");

  const cmd = buildOrderCommand(selectedPlan, PRODUCT_SLUG);
  document.getElementById("orderCommandBox").textContent = cmd;

  const subject = selectedPlan === "all_access"
    ? "选购 OPC 全站通票 p=* (¥39 / $14.99)"
    : "选购 seal-pdf Pro 单品永久买断 (¥15)";
  const mailtoHref = `mailto:${SUPPORT_EMAIL_QQ}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(cmd)}`;
  document.getElementById("mailtoQuickQqLink").href = mailtoHref;
}

function openCheckoutModal(defaultPlan = "single") {
  selectedPlan = defaultPlan;
  syncCheckoutPlanUI();
  document.getElementById("copyFeedbackMsg").textContent = "";
  checkoutModal.hidden = false;
  document.getElementById("modalOpcTokenInput").value = document.getElementById("opcTokenInput").value;
}

function closeCheckoutModal() {
  checkoutModal.hidden = true;
}

document.getElementById("openCheckoutTopBtn").addEventListener("click", () => openCheckoutModal("single"));
document.getElementById("openSingleCheckoutBtn").addEventListener("click", () => openCheckoutModal("single"));
document.getElementById("openAllAccessCheckoutBtn").addEventListener("click", () => openCheckoutModal("all_access"));
document.getElementById("closeCheckoutModalBtn").addEventListener("click", closeCheckoutModal);
checkoutModal.addEventListener("click", (e) => {
  if (e.target === checkoutModal) closeCheckoutModal();
});

document.getElementById("planSingleCard").addEventListener("click", () => {
  selectedPlan = "single";
  syncCheckoutPlanUI();
});
document.getElementById("planAllAccessCard").addEventListener("click", () => {
  selectedPlan = "all_access";
  syncCheckoutPlanUI();
});

document.getElementById("copyOrderCmdBtn").addEventListener("click", () => {
  copyTextWithFeedback(buildOrderCommand(selectedPlan, PRODUCT_SLUG), "订单口令");
});
document.getElementById("copyQqBtn").addEventListener("click", () => {
  copyTextWithFeedback(SUPPORT_QQ, "客服 QQ");
});
document.getElementById("copyQqMailBtn").addEventListener("click", () => {
  copyTextWithFeedback(SUPPORT_EMAIL_QQ, "QQ 邮箱");
});
document.getElementById("copyGmailBtn").addEventListener("click", () => {
  copyTextWithFeedback(SUPPORT_EMAIL_GMAIL, "Gmail 邮箱");
});

function syncProState(unlocked, payload = null) {
  isPro = unlocked;
  const dot = document.getElementById("licenseDot");
  const title = document.getElementById("licenseTitle");
  const pdfBtn = document.getElementById("exportProPdfBtn");
  const pngBtn = document.getElementById("exportProPngZipBtn");
  const topBtn = document.getElementById("openCheckoutTopBtn");

  if (unlocked) {
    const scopeLabel = payload?.p === "*" ? "全站通票 All-Access" : (payload?.e || PRODUCT_SLUG);
    dot.classList.add("ok");
    title.textContent = `已解锁 Pro 永久版（授权范围：${scopeLabel}）`;
    pdfBtn.textContent = "⬇️ 导出无水印全套骑缝合同多页矢量 PDF";
    pngBtn.textContent = "⬇️ 批量导出各页 300DPI 无损 PNG";
    topBtn.textContent = "✅ 已解锁 Pro 永久版";
  } else {
    dot.classList.remove("ok");
    title.textContent = "当前版本：免费版（透明抠图与单页盖章 PDF 免费 · 多页骑缝 PDF 需激活）";
    pdfBtn.textContent = "🔒 导出无水印全套骑缝合同多页 PDF (Pro ¥15)";
    pngBtn.textContent = "🔒 批量导出各页 300DPI 无损 PNG (Pro)";
    topBtn.textContent = "💎 解锁 Pro ¥15 · 全站通票 ¥39";
  }
  renderContractStage();
}

async function handleTokenActivation(rawToken, feedbackEl) {
  const token = String(rawToken || "").trim();
  const res = await verifyLicenseToken(token, { expectedProduct: PRODUCT_SLUG });
  if (res.valid) {
    try { localStorage.setItem(STORAGE_KEY, token); } catch {}
    document.getElementById("opcTokenInput").value = token;
    document.getElementById("modalOpcTokenInput").value = token;
    const scopeText = res.payload?.p === "*" ? "全站通票 (p=\"*\")" : "Seal-PDF Pro";
    feedbackEl.style.color = "#15803d";
    feedbackEl.textContent = `✅ Ed25519 验签通过（${scopeText}）！无水印骑缝章与多页矢量 PDF 导出已永久解锁。`;
    syncProState(true, res.payload);
    setTimeout(() => {
      if (!checkoutModal.hidden) closeCheckoutModal();
    }, 900);
  } else {
    feedbackEl.style.color = "#b91c1c";
    feedbackEl.textContent = `❌ 激活失败（${res.reason}），请检查完整 OPC1. 激活码。`;
    syncProState(false);
  }
}

document.getElementById("activateBtn").addEventListener("click", () => {
  handleTokenActivation(
    document.getElementById("opcTokenInput").value,
    document.getElementById("activateMsg")
  );
});

document.getElementById("modalActivateBtn").addEventListener("click", () => {
  handleTokenActivation(
    document.getElementById("modalOpcTokenInput").value,
    document.getElementById("modalActivateMsg")
  );
});

(async () => {
  syncCheckoutPlanUI();
  refreshSealCanvas();
  generateShadowedPaperSample();
  await buildSampleContractPages();

  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      document.getElementById("opcTokenInput").value = saved;
      const res = await verifyLicenseToken(saved, { expectedProduct: PRODUCT_SLUG });
      if (res.valid) syncProState(true, res.payload);
    }
  } catch {}

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
})();
