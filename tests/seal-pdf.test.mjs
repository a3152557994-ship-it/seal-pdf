import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as PDFLib from "../docs/vendor/pdf-lib.esm.min.js";
import * as pdfjsLib from "../docs/vendor/pdf.min.mjs";

import {
  PUBLIC_SPKI_BASE64,
  PRODUCT_SLUG,
  ALL_ACCESS_PRICE_LABEL,
  buildOrderCommand,
  extractTransparentSignature,
  smoothSignatureStrokes,
  computeCircularSealLayout,
  computeOvalSealLayout,
  computeSquareLegalSealLayout,
  applyInkTextureNoise,
  computePerforationSlices,
  sliceRgbaImage,
  encodeRgbaToPng,
  createVectorContractSamplePdf,
  stampContractPdfWithPdfLib,
  buildMultiPageJpegPdf,
  verifyLicenseToken,
} from "../src/seal-engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("../docs/vendor/pdf.worker.min.mjs", import.meta.url).toString();
const CMAP_URL = path.join(ROOT, "docs", "vendor", "cmaps") + "/";

function toBase64Url(buf) {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function signTestToken(payloadObj, privateKey) {
  const payloadB64 = toBase64Url(Buffer.from(JSON.stringify(payloadObj), "utf8"));
  const sig = crypto.sign(null, Buffer.from(`OPC1.${payloadB64}`, "utf8"), privateKey);
  return `OPC1.${payloadB64}.${toBase64Url(sig)}`;
}

test("src/seal-engine.mjs and docs/seal-engine.js stay byte-identical, vendor bundle < 20MB, and SW caches vendor files", () => {
  const srcBytes = fs.readFileSync(path.join(ROOT, "src", "seal-engine.mjs"), "utf8");
  const docsBytes = fs.readFileSync(path.join(ROOT, "docs", "seal-engine.js"), "utf8");
  assert.equal(srcBytes, docsBytes);
  assert.equal(PUBLIC_SPKI_BASE64, "MCowBQYDK2VwAyEAP5NCVP7CT0tgaGLSGMe4r87SjYRWTM6gN6igBZYSXys=");
  assert.equal(PRODUCT_SLUG, "seal-pdf");
  assert.equal(ALL_ACCESS_PRICE_LABEL, "¥39 / $14.99");

  const swText = fs.readFileSync(path.join(ROOT, "docs", "sw.js"), "utf8");
  assert.ok(swText.includes("./vendor/pdf-lib.min.js"));
  assert.ok(swText.includes("./vendor/pdf.min.mjs"));
  assert.ok(swText.includes("./vendor/pdf.worker.min.mjs"));

  const htmlText = fs.readFileSync(path.join(ROOT, "docs", "index.html"), "utf8");
  const appText = fs.readFileSync(path.join(ROOT, "docs", "app.js"), "utf8");
  assert.ok(htmlText.includes('accept="application/pdf,image/*,.pdf"'));
  assert.equal(htmlText.includes("OPC1."), false);
  assert.ok(appText.includes("let isPro = true;"));
  assert.ok(htmlText.includes("数创引擎工作室"));
  assert.ok(htmlText.includes("3152557994@qq.com"));
  assert.ok(htmlText.includes("严禁伪造、变造任何他人或未经授权机构的印章"));
  assert.equal(htmlText.includes("168"), false);
  assert.equal(htmlText.includes("$49"), false);

  // Check total docs directory size < 20MB
  let totalBytes = 0;
  function sumSize(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) sumSize(full);
      else totalBytes += fs.statSync(full).size;
    }
  }
  sumSize(path.join(ROOT, "docs"));
  assert.ok(totalBytes < 20 * 1024 * 1024, `Expected docs/ < 20MB, got ${totalBytes}`);
});

test("extractTransparentSignature removes uneven gray shadow background into Alpha=0 while preserving crisp pen strokes", () => {
  const w = 120;
  const h = 80;
  const src = new Uint8ClampedArray(w * h * 4);

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const p = (y * w + x) * 4;
      const bgLum = Math.round(240 - (x / w) * 115);
      src[p] = bgLum;
      src[p + 1] = bgLum;
      src[p + 2] = bgLum - 4;
      src[p + 3] = 255;
    }
  }

  for (let y = 39; y <= 41; y += 1) {
    for (let x = 15; x <= 105; x += 1) {
      const p = (y * w + x) * 4;
      src[p] = 28;
      src[p + 1] = 32;
      src[p + 2] = 42;
      src[p + 3] = 255;
    }
  }

  const speckIdx = (10 * w + 10) * 4;
  src[speckIdx] = 50;
  src[speckIdx + 1] = 50;
  src[speckIdx + 2] = 50;

  const out = extractTransparentSignature(src, w, h, {
    inkColor: "blue",
    shadowThreshold: 18,
    inkSolidThreshold: 45,
  });

  assert.equal(out.rgba[(2 * w + 2) * 4 + 3], 0);
  assert.equal(out.rgba[(75 * w + 115) * 4 + 3], 0);
  assert.equal(out.rgba[speckIdx + 3], 0);
  const strokeIdx = (40 * w + 95) * 4;
  assert.ok(out.rgba[strokeIdx + 3] > 200);
  assert.equal(out.rgba[strokeIdx], 15);
  assert.equal(out.rgba[strokeIdx + 1], 61);
  assert.equal(out.rgba[strokeIdx + 2], 145);
  assert.ok(out.transparencyRatio > 0.85);
});

test("Perforation seal (骑缝章) N-equal slicer computes contiguous pixel-exact slices and right-edge coordinates", () => {
  for (const pageCount of [2, 3, 5, 7]) {
    const slices = computePerforationSlices(900, 900, pageCount, {
      pageWidth: 1240,
      pageHeight: 1754,
      targetSealHeight: 220,
      verticalRatio: 0.5,
    });

    assert.equal(slices.length, pageCount);
    const widthSum = slices.reduce((acc, s) => acc + s.srcWidth, 0);
    assert.equal(widthSum, 900, `Expected exact width sum 900 for N=${pageCount}, got ${widthSum}`);

    for (let i = 0; i < slices.length; i += 1) {
      const s = slices[i];
      if (i > 0) {
        assert.equal(s.srcX, slices[i - 1].srcX + slices[i - 1].srcWidth);
      }
      assert.equal(s.destX + s.destWidth, 1240);
      assert.ok(Math.abs(s.destXExact + s.destWidthExact - 1240) < 1e-6);
      assert.equal(s.edge, "right");
    }
  }
});

test("True PDF Engine: loads multi-page vector .pdf contract, slices transparent seal across all pages via pdf-lib, and preserves original vector text & dimensions", async () => {
  // 1. Generate a genuine 3-page A4 vector PDF contract
  const rawContractPdf = await createVectorContractSamplePdf(PDFLib);
  assert.equal(Buffer.from(rawContractPdf.subarray(0, 5)).toString("ascii"), "%PDF-");

  // 2. Verify pdf.js loads all 3 pages and extracts original vector Chinese text
  const loadedBefore = await pdfjsLib.getDocument({
    data: rawContractPdf.slice(),
    cMapUrl: CMAP_URL,
    cMapPacked: true,
  }).promise;
  assert.equal(loadedBefore.numPages, 3);

  // 3. Synthesize a 120x120 True-Alpha circular vermilion ring seal RGBA + transparent signature PNG
  const sealW = 120;
  const sealH = 120;
  const sealRgba = new Uint8ClampedArray(sealW * sealH * 4);
  for (let y = 0; y < sealH; y += 1) {
    for (let x = 0; x < sealW; x += 1) {
      const dist = Math.hypot(x - 60, y - 60);
      if (dist >= 46 && dist <= 54) {
        const p = (y * sealW + x) * 4;
        sealRgba[p] = 200;
        sealRgba[p + 1] = 30;
        sealRgba[p + 2] = 30;
        sealRgba[p + 3] = 240;
      }
    }
  }
  const fullSealPng = encodeRgbaToPng(sealRgba, sealW, sealH);
  assert.deepEqual(Array.from(fullSealPng.subarray(0, 4)), [137, 80, 78, 71]);

  // 4. Stamp all 3 pages with perforation slices + main seal & signature on page 3 using pdf-lib
  const sourcePages = [0, 1, 2].map((pageIndex) => ({
    kind: "pdf",
    pdfBytes: rawContractPdf,
    pageIndex,
  }));

  const stampedPdfBytes = await stampContractPdfWithPdfLib(PDFLib, {
    pages: sourcePages,
    mainSeal: {
      enabled: true,
      pageIndex: 2,
      xRatio: 0.62,
      yRatio: 0.72,
      widthRatio: 0.2,
      heightRatio: 0.14,
      pngBytes: fullSealPng,
    },
    signature: {
      enabled: true,
      pageIndex: 2,
      xRatio: 0.58,
      yRatio: 0.78,
      widthRatio: 0.22,
      heightRatio: 0.08,
      pngBytes: fullSealPng,
    },
    perforation: {
      enabled: true,
      sealRgba,
      sealWidth: sealW,
      sealHeight: sealH,
      sealHeightRatio: 0.145,
      verticalRatio: 0.52,
    },
  });

  // 5. Verify exported PDF header, page count, exact A4 dimensions, and preserved vector text!
  assert.equal(Buffer.from(stampedPdfBytes.subarray(0, 5)).toString("ascii"), "%PDF-");
  const verifiedDoc = await PDFLib.PDFDocument.load(stampedPdfBytes);
  assert.equal(verifiedDoc.getPageCount(), 3);
  for (let i = 0; i < 3; i += 1) {
    const { width, height } = verifiedDoc.getPage(i).getSize();
    assert.ok(Math.abs(width - 595.28) < 0.05);
    assert.ok(Math.abs(height - 841.89) < 0.05);
  }

  // Re-open with pdf.js to prove vector text was NOT destroyed/rasterized into blurry JPEG
  const loadedAfter = await pdfjsLib.getDocument({
    data: stampedPdfBytes.slice(),
    cMapUrl: CMAP_URL,
    cMapPacked: true,
  }).promise;
  assert.equal(loadedAfter.numPages, 3);
  const p1Text = (await (await loadedAfter.getPage(1)).getTextContent()).items.map((it) => it.str).join("");
  assert.ok(p1Text.includes("上海瀚海供应链管理有限公司"), `Expected preserved vector text, got: ${p1Text}`);

  // 6. Also verify Free single-page stamped PDF export (`onlyPageIndices: [2]`) outputs a 1-page valid PDF
  const singlePagePdf = await stampContractPdfWithPdfLib(PDFLib, {
    pages: sourcePages,
    onlyPageIndices: [2],
    mainSeal: { enabled: true, pageIndex: 2, xRatio: 0.6, yRatio: 0.7, widthRatio: 0.2, heightRatio: 0.14, pngBytes: fullSealPng },
    perforation: { enabled: false },
  });
  const singleDoc = await PDFLib.PDFDocument.load(singlePagePdf);
  assert.equal(singleDoc.getPageCount(), 1);
});

test("Seal geometries, smooth strokes, ink texture & order commands work cleanly", () => {
  const circ = computeCircularSealLayout({ size: 360, mainText: "星辰工作室测试", subText: "测试章" });
  assert.equal(circ.starVertices.length, 10);
  assert.equal(circ.topArcChars.length, 7);

  const oval = computeOvalSealLayout({ size: 360, mainText: "星辰工作室财务测试" });
  assert.ok(oval.rx > oval.ry);

  const sq = computeSquareLegalSealLayout({ size: 300, mainText: "张明" });
  assert.deepEqual(sq.cells.map((c) => c.char), ["张", "明", "之", "印"]);

  const segs = smoothSignatureStrokes([
    { x: 10, y: 20, pressure: 0.3, time: 0 },
    { x: 40, y: 50, pressure: 0.8, time: 20 },
    { x: 80, y: 30, pressure: 0.5, time: 40 },
  ]);
  assert.equal(segs.length, 2);

  const rgba = new Uint8ClampedArray([200, 30, 30, 255, 200, 30, 30, 255, 0, 0, 0, 0]);
  applyInkTextureNoise(rgba, 3, 1, { intensity: 0.4, seed: 42 });
  assert.equal(rgba[11], 0);

  assert.ok(buildOrderCommand("all_access").includes("¥39 / $14.99"));
  assert.ok(buildOrderCommand("single").includes("¥15"));

  const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
  const pdfBytes = buildMultiPageJpegPdf([{ jpegBytes: fakeJpeg, widthPx: 760, heightPx: 1075 }]);
  assert.equal(Buffer.from(pdfBytes.subarray(0, 8)).toString("ascii"), "%PDF-1.4");
});

test("OPC1 Ed25519 license verification accepts seal-pdf AND p='*' All-Access tokens while rejecting invalid/expired tokens", async () => {
  const fakePayload = toBase64Url(Buffer.from(JSON.stringify({ v: 1, p: "seal-pdf", exp: 0 }), "utf8"));
  const badRes = await verifyLicenseToken(`OPC1.${fakePayload}.${toBase64Url(Buffer.alloc(64, 9))}`);
  assert.equal(badRes.valid, false);
  assert.equal(badRes.reason, "BAD_SIGNATURE");

  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const testSpkiB64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const nowSec = 1794900000;

  const validSingle = signTestToken({ v: 1, p: "seal-pdf", e: "legal@company.cn", exp: 0 }, privateKey);
  const okSingle = await verifyLicenseToken(validSingle, { publicSpkiBase64: testSpkiB64, nowSec });
  assert.equal(okSingle.valid, true);

  const validWildcard = signTestToken({ v: 1, p: "*", e: "vip@company.cn", exp: 0 }, privateKey);
  const okWildcard = await verifyLicenseToken(validWildcard, { publicSpkiBase64: testSpkiB64, nowSec });
  assert.equal(okWildcard.valid, true);
  assert.equal(okWildcard.payload.p, "*");

  const wrong = signTestToken({ v: 1, p: "invoice-a4", exp: 0 }, privateKey);
  const wrongRes = await verifyLicenseToken(wrong, { publicSpkiBase64: testSpkiB64, nowSec });
  assert.equal(wrongRes.valid, false);
  assert.equal(wrongRes.reason, "PRODUCT_MISMATCH");

  const expired = signTestToken({ v: 1, p: "seal-pdf", exp: nowSec - 30 }, privateKey);
  const expRes = await verifyLicenseToken(expired, { publicSpkiBase64: testSpkiB64, nowSec });
  assert.equal(expRes.valid, false);
  assert.equal(expRes.reason, "EXPIRED");
});

test("Repository contains zero local path or private key leaks", () => {
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (/\.(mjs|js|json|webmanifest|html|css|md|txt|xml)$/i.test(ent.name)) {
        const text = fs.readFileSync(full, "utf8");
        assert.equal(text.includes("/Users/" + "wang"), false, `Path leak in ${full}`);
        assert.equal(text.includes("BEGIN " + "PRIVATE KEY"), false, `Private key leak in ${full}`);
      }
    }
  }
  walk(ROOT);
});
