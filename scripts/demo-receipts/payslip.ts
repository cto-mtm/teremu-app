/**
 * Render the FICTIONAL payroll summary sheets the e2e payslip spec scans
 * (docs/client-feedback-2026-11-plan.md #16).
 *
 *   npx tsx scripts/demo-receipts/payslip.ts
 *
 * Two sheets (one per Playwright project — the API refuses the same bytes
 * twice), saved to docs/samples/dummy/payslip-summary-{a,b}.jpg. Every
 * name, company and figure is invented; no person is listed at all — the
 * sheet prints totals only, like the figures Teremu keeps.
 *
 * The top-left MAGENTA TAB is the offline OCR mock's switch: a page that
 * carries it reads as a payslip without a model (ocr.ts hasPayslipMark).
 * It is pixels, not metadata, because the app re-encodes every capture
 * before upload. A real model just sees a coloured corner.
 */
import { createCanvas } from "@napi-rs/canvas";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OUT_DIR = path.join(ROOT, "docs/samples/dummy");
const W = 900;
const H = 1200;
const SANS = "Arial, Helvetica, sans-serif";

interface Sheet {
  file: string;
  company: string;
  agency: string;
  period: string;
  employees: number;
  gross: string;
  ss: string;
  net: string;
  cost: string;
}

const SHEETS: Sheet[] = [
  {
    file: "payslip-summary-a.jpg",
    company: "Restaurante Ficticio Ejemplo, S.L.",
    agency: "Gestoría Modelo (ejemplo)",
    period: "Octubre 2026",
    employees: 4,
    gross: "9.800,00",
    ss: "3.234,00",
    net: "7.889,60",
    cost: "13.034,00",
  },
  {
    file: "payslip-summary-b.jpg",
    company: "Casa de Comidas Inventada, S.L.",
    agency: "Asesoría Imaginaria (ejemplo)",
    period: "Octubre 2026",
    employees: 4,
    gross: "9.800,00",
    ss: "3.234,00",
    net: "7.889,60",
    cost: "13.034,00",
  },
];

function render(s: Sheet): Buffer {
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fdfcfa";
  ctx.fillRect(0, 0, W, H);
  // The mock's switch: a solid magenta tab in the top-left corner (≥ 6 %
  // of the short edge, so the sampled 2–6 % square is all tab).
  ctx.fillStyle = "#ff00ff";
  ctx.fillRect(0, 0, 80, 80);

  const text = (t: string, x: number, y: number, font: string, align: CanvasTextAlign = "left") => {
    ctx.font = font;
    ctx.textAlign = align;
    ctx.fillStyle = "#1c1917";
    ctx.fillText(t, x, y);
  };
  const L = 120;
  const R = W - 80;
  text(s.agency, L, 140, `16px ${SANS}`);
  text("RESUMEN DE NÓMINAS", L, 200, `bold 34px ${SANS}`);
  text(`Empresa: ${s.company}`, L, 250, `18px ${SANS}`);
  text(`Periodo: ${s.period}`, L, 280, `18px ${SANS}`);
  text(`Nº de trabajadores: ${s.employees}`, L, 310, `18px ${SANS}`);
  text("DOCUMENTO DE EJEMPLO — DATOS FICTICIOS", L, 350, `bold 14px ${SANS}`);

  let y = 440;
  const rows: [string, string][] = [
    ["Total devengado", s.gross],
    ["Seguridad Social a cargo de la empresa", s.ss],
    ["Líquido total a percibir", s.net],
  ];
  ctx.strokeStyle = "#1c1917";
  for (const [label, value] of rows) {
    text(label, L, y, `20px ${SANS}`);
    text(`${value} €`, R, y, `20px ${SANS}`, "right");
    y += 56;
  }
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(L, y - 30);
  ctx.lineTo(R, y - 30);
  ctx.stroke();
  text("TOTAL COSTE EMPRESA", L, y + 10, `bold 24px ${SANS}`);
  text(`${s.cost} €`, R, y + 10, `bold 24px ${SANS}`, "right");
  return canvas.toBuffer("image/jpeg", 90);
}

mkdirSync(OUT_DIR, { recursive: true });
for (const s of SHEETS) {
  writeFileSync(path.join(OUT_DIR, s.file), render(s));
  console.log(`wrote docs/samples/dummy/${s.file}`);
}
