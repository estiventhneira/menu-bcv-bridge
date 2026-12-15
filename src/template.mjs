// Mirror of src/lib/printing/templates/kitchen-ticket.ts, in JS/ESM.
// Both files render identical bytes for the same payload.

import { EscPos, wrap } from "./escpos.mjs";
import { rasterColsFor, romColsFor } from "./raster-text.mjs";

const DEFAULT_COLS = 48;

// Mirror of RASTER_FONTS / rasterFontOf in src/lib/printing/print-settings.ts:
// `font: "raster:<name>"` selects a glyph atlas (text printed as GS v 0
// images); unknown names fall back to the ROM font like any other value.
const RASTER_FONTS = ["jetbrains-mono"];
function rasterFontOf(settings) {
  const f = settings.font;
  if (typeof f !== "string" || !f.startsWith("raster:")) return null;
  const name = f.slice("raster:".length);
  return RASTER_FONTS.includes(name) ? name : null;
}
// Mirror of FEED_CUT_LINE_DOTS in src/lib/printing/print-settings.ts — the line
// spacing pinned before the pre-cut feed so `feed_before_cut` means the same
// physical distance at every text size.
const FEED_CUT_LINE_DOTS = 34;

function formatHeader(p) {
  if (p.order_type === "takeout") return "PARA LLEVAR";
  if (p.order_type === "delivery") return "DELIVERY";
  if (p.table_label) return `MESA ${p.table_label}`;
  return "MESA -";
}

// A `table_changed` notice that is really an order-type change (252) —
// mirror of isTypeChangeNotice in kitchen-ticket.ts.
function isTypeChangeNotice(p) {
  return (
    p.kind === "kitchen_modification" &&
    p.modification_type === "table_changed" &&
    !!p.previous_order_type &&
    p.previous_order_type !== p.order_type
  );
}

// A dish-swap notice (0.9.2): one SUSTITUIDO ticket for the old and new
// line — mirror of isSwapNotice in kitchen-ticket.ts.
function isSwapNotice(p) {
  return (
    p.kind === "kitchen_modification" &&
    p.modification_type === "added" &&
    (p.replaced_items?.length ?? 0) > 0
  );
}

/** " #N" for «Número de reimpresión» — mirror of kitchen-ticket.ts. */
function reprintNumberLabel(L, meta) {
  const n = meta?.reprint_number;
  if (L.numero_reimpresion !== true || !meta?.reprint) return "";
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? ` #${n}` : "";
}

function formatTime(iso) {
  try {
    const d = new Date(iso);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const mo = String(d.getMonth() + 1).padStart(2, "0");
    return `${dd}/${mo} ${hh}:${mm}`;
  } catch { return iso; }
}

// Bs/COP get thousands dots ("12.432 Bs"); `group` false keeps the compact
// legacy form for slots too narrow for them (mirror of kitchen-ticket.ts).
function formatMoney(amount, currency, usdSymbol = "$", group = true) {
  if (currency === "USD") return `${usdSymbol}${Number(amount).toFixed(2)}`;
  const whole = Math.round(Number(amount)).toString();
  const fixed = group ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, ".") : whole;
  return `${fixed} ${currency === "VES" ? "Bs" : "$"}`;
}

/** Caption under the signature line of a fiado receipt (0.6.9). */
const SIGNATURE_LABEL = "Firma del cliente";
/** Caption under the signature line of a cortesía receipt. */
const CASHIER_SIGNATURE_LABEL = "Firma del cajero";

/** "  En bolívares" — a vuelto-dividido row label (mirror of kitchen-ticket.ts). */
function changePartLabel(currency, usdSymbol) {
  const word =
    currency === "VES"
      ? "bolívares"
      : currency === "COP"
        ? "pesos"
        : usdSymbol === "€"
          ? "euros"
          : "dólares";
  return `  En ${word}`;
}

function centerIn(s, width) {
  if (s.length >= width) return s.slice(0, width);
  const total = width - s.length;
  const left = Math.floor(total / 2);
  return " ".repeat(left) + s + " ".repeat(total - left);
}

// Mirror of bucketForKind / resolveLineToggles in src/lib/printing/print-settings.ts.
// Line visibility resolves per ticket KIND: `lines` is the shared base (all
// pre-split configs live there), `lines_comanda` / `lines_caja` layer on top.
function bucketForKind(kind) {
  return kind === "customer_ticket" ? "caja" : "comanda";
}

function resolveLineToggles(settings, kind) {
  const base = settings.lines ?? {};
  const over =
    bucketForKind(kind) === "caja" ? settings.lines_caja : settings.lines_comanda;
  if (!over) return base;
  const merged = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v !== undefined) merged[k] = v;
  }
  return merged;
}

// Mirror of textSizeForBucket / resolveTextSize in print-settings.ts (0.5.6):
// per-face size overrides; undefined = follow the shared `text_size`.
function textSizeForBucket(settings, bucket) {
  const over =
    bucket === "caja" ? settings.text_size_caja : settings.text_size_comanda;
  return over ?? settings.text_size ?? "normal";
}

function resolveTextSize(settings, kind) {
  return textSizeForBucket(settings, bucketForKind(kind));
}

// Mirror of itemsTextSizeForBucket / resolveItemsTextSize: item lines may be
// sized apart from the body; undefined = same as the face's text size.
function resolveItemsTextSize(settings, kind) {
  const bucket = bucketForKind(kind);
  const over =
    bucket === "caja" ? settings.items_text_size_caja : settings.items_text_size_comanda;
  return over ?? textSizeForBucket(settings, bucket);
}

export function renderKitchenTicket(p, cols = DEFAULT_COLS, settings = {}, opts = {}) {
  const rawCols = Math.max(16, Math.round(cols) || DEFAULT_COLS);
  // Raster text: only with the atlas the settings name, and never wider than
  // the head (mirror of kitchen-ticket.ts).
  const rasterName = rasterFontOf(settings);
  const rasterFont =
    rasterName && opts.rasterFont && opts.rasterFont.name === rasterName ? opts.rasterFont : null;
  // Letter spacing widens every cell, so the budget is the CELL PITCH, not a
  // bare 12 dots: at `char_spacing` 2 a 48-column line needs 672 dots on a
  // 576-dot head and the tail was thrown away (the COP column of TOTAL EN
  // MONEDAS first). Spacing 0 ⇒ `paperDots / 12`, exactly as before. ROM
  // fonts budget the same way (the printer reflows the overflow onto a second
  // line); at spacing 0 they keep `cols` untouched.
  const charSpacing = settings.char_spacing ?? 0;
  const COLS = !opts.paperDots
    ? rawCols
    : rasterFont
      ? Math.max(16, Math.min(rawCols, rasterColsFor(opts.paperDots, charSpacing)))
      : charSpacing > 0
        ? Math.max(16, Math.min(rawCols, romColsFor(opts.paperDots, settings.font, charSpacing)))
        : rawCols;
  const COLS_BIG = Math.floor(COLS / 2);
  const esc = new EscPos(
    rasterFont ? { rasterText: { font: rasterFont, cols: COLS, charSpacing } } : {},
  );
  const L = resolveLineToggles(settings, p.kind);
  const usdSymbol = settings.usd_symbol ?? "$";
  // `tip_label` (0.6.5), mirror of kitchen-ticket.ts: "Servicio" instead of
  // "Propina", with the adjective agreeing (sugerido / sugerida).
  const servicio = settings.tip_label === "servicio";
  const tipWord = servicio ? "Servicio" : "Propina";
  const tipSuggested = servicio ? "sugerido" : "sugerida";
  const TIP_WORD = tipWord.toUpperCase();

  // ----- Per-printer formatting (mirror of kitchen-ticket.ts) -----
  // Only emitted when non-default so an unconfigured printer prints
  // byte-identical to before.
  if (settings.font === "intensa") esc.doubleStrike(true);
  if (settings.char_spacing && settings.char_spacing > 0) {
    esc.charSpacing(settings.char_spacing);
  }
  const textSize = resolveTextSize(settings, p.kind);
  const hFor = (size) =>
    size === "pequeno" ? 1 : size === "grande" ? 3 : size === "extra" ? 4 : 2;
  const bodyH = hFor(textSize);
  const headH = Math.max(2, bodyH);
  // Item lines can be sized apart from the body (mirror of kitchen-ticket.ts).
  const itemH = hFor(resolveItemsTextSize(settings, p.kind));
  const usesMagnify = Math.max(bodyH, itemH) > 2;
  // Line spacing follows the text height when size != normal (see
  // kitchen-ticket.ts); normal keeps the printer default.
  const sizeControlsSpacing = bodyH !== 2 || itemH !== 2;
  const lsStep = settings.line_spacing || 0;
  // Negative steps tighten below the printer default; feeds floored at 12
  // dots so escpos never falls back to ESC 2 (mirror of kitchen-ticket.ts).
  const lsFor = (hMul) => Math.max(12, 24 * hMul + 8 + lsStep * 12);
  if (!sizeControlsSpacing && lsStep !== 0) {
    esc.lineSpacing(Math.max(12, 48 + lsStep * 12));
  }
  const emphasis = (b = {}) => ({
    bold: b.bold || settings.bold_all,
    underline: b.underline,
    font: settings.font === "B" ? "B" : settings.font === "C" ? "C" : undefined,
  });
  const scaled = (widthMul, heightMul, b = {}) => {
    if (sizeControlsSpacing) esc.lineSpacing(lsFor(heightMul));
    if (heightMul <= 2 && widthMul <= 2) {
      esc.style({
        ...emphasis(b),
        doubleHeight: heightMul === 2,
        doubleWidth: widthMul === 2,
      });
    } else {
      // Style first, magnify LAST: ESC ! bits 4/5 and GS ! share one size
      // register on Epson-spec printers (last received command wins), so a
      // trailing ESC ! reset grande/extra to ×1 (mirror of kitchen-ticket.ts).
      esc.style(emphasis(b));
      esc.magnify(widthMul, heightMul);
    }
  };
  const med = (b = {}) => scaled(1, bodyH, b);
  const items = (b = {}) => scaled(1, itemH, b);
  const big = (b = {}) => scaled(2, headH, b);
  const plain = () => {
    if (usesMagnify) esc.magnify(1, 1);
    esc.style({});
    // Blank-line gaps (`feed`) after a block ride on the CURRENT ESC 3 feed,
    // so after a headline (2x) at "pequeno" a gap fed 56 dots — nearly twice
    // the body line and more than the normal-size layout it was meant to
    // shrink. Restore the body feed so gaps are one body line tall. Only
    // needed when headlines are taller than the body (pequeno); at grande/
    // extra both share one height so the bytes stay unchanged. Same restore
    // after an item block sized apart from the body.
    if (sizeControlsSpacing && (headH !== bodyH || itemH !== bodyH)) {
      esc.lineSpacing(lsFor(bodyH));
    }
  };

  // ----- Logo (letterhead) -----
  // Mirror of the logo block in kitchen-ticket.ts: GS v 0 raster, centered
  // by zero-byte row padding to cols × 12 dots. Skip (don't clip) logos
  // wider than the paper; a corrupt raster must never kill a receipt.
  if (p.logo?.data) {
    try {
      const bytes = new Uint8Array(Buffer.from(p.logo.data, "base64"));
      const bytesPerRow = Math.ceil(p.logo.width / 8);
      const targetBytes = Math.floor((COLS * 12) / 8);
      if (
        p.logo.height > 0 &&
        bytes.length === bytesPerRow * p.logo.height &&
        bytesPerRow <= targetBytes
      ) {
        const padLeft = Math.floor((targetBytes - bytesPerRow) / 2);
        const padded = new Uint8Array(targetBytes * p.logo.height);
        for (let y = 0; y < p.logo.height; y++) {
          padded.set(
            bytes.subarray(y * bytesPerRow, (y + 1) * bytesPerRow),
            y * targetBytes + padLeft
          );
        }
        esc.align("left").raster(padded, targetBytes, p.logo.height).feed(1);
      }
    } catch {
      // ignore — fall through to the text-only ticket
    }
  }

  // ----- Reprint banner (any kind) — mirror of kitchen-ticket.ts -----
  if (L.reimpresion !== false && p.meta?.reprint) {
    esc.align("center");
    med({ bold: true });
    esc.line("*** REIMPRESION ***");
    plain();
    esc.feed(1);
  }

  // ----- Cierre banner (paid recibo) — mirror of kitchen-ticket.ts -----
  if (L.cierre !== false && p.kind === "customer_ticket" && p.meta?.settled) {
    esc.align("center");
    med({ bold: true });
    esc.line("*** CIERRE ***");
    plain();
    esc.feed(1);
  }

  const typeChange = isTypeChangeNotice(p);
  const swap = isSwapNotice(p);
  if (p.kind === "kitchen_modification") {
    esc.align("center");
    big({ bold: true });
    esc.line(
      p.modification_type === "cancelled"
        ? "ANULADO"
        : typeChange
          ? "CAMBIO DE TIPO"
          : p.modification_type === "table_changed"
            ? "CAMBIO DE MESA"
            : swap
              ? "SUSTITUIDO"
              : "AGREGADO",
    );
    plain();
    esc.feed(1);
  } else if (p.kind === "test") {
    esc.align("center");
    big({ bold: true });
    esc.line("TEST");
    plain();
    esc.feed(1);
  } else if (p.kind === "customer_ticket" && L.caja_banner === true) {
    // Inverted default: the recibo banner only prints when explicitly enabled.
    esc.align("center");
    big({ bold: true });
    esc.line("CAJA / CLIENTE");
    plain();
    esc.feed(1);
  }

  const showOrdenNumero = L.orden_numero !== false;
  // A type-change notice IS its header: print it even when the layout hides
  // the order type (mirror of kitchen-ticket.ts).
  const showTipoOrden = L.tipo_orden !== false || typeChange;
  if (showOrdenNumero || showTipoOrden) {
    esc.align("center");
    big({ bold: true });
    if (showOrdenNumero) esc.line(`ORDEN #${p.order_number}`);
    if (showTipoOrden) {
      esc.line(formatHeader(p));
      if (typeChange) {
        med({ bold: true });
        esc.line(
          `ANTES: ${formatHeader({
            order_type: p.previous_order_type,
            table_label: p.previous_table_label,
          })}`,
        );
      } else if (p.modification_type === "table_changed" && p.previous_table_label) {
        // The big header already shows the NEW table; cooks also need the old
        // one to know which pending dishes this refers to.
        med({ bold: true });
        esc.line(`ANTES: MESA ${p.previous_table_label}`);
      }
    }
    plain();
    esc.feed(1);
  }

  // ----- Factura fiscal (232, mirror of kitchen-ticket.ts) -----
  if (p.kind === "customer_ticket" && L.factura !== false && p.fiscal) {
    const f = p.fiscal;
    esc.align("center");
    med({ bold: true });
    esc.line(
      f.kind === "maquina_fiscal"
        ? `FACTURA FISCAL N° ${f.number}`
        : `FACTURA${f.serie ? ` Serie ${f.serie}` : ""} N° ${f.number}`,
    );
    plain();
    med();
    if (f.kind === "maquina_fiscal") {
      if (f.machine_registration_number) {
        esc.line(`Máq. fiscal ${f.machine_registration_number}`);
      }
    } else if (f.control_number) {
      esc.line(`N° de Control ${f.control_number}`);
    }
    esc.align("left");
    const issuer = [f.issuer_tax_id ? `RIF ${f.issuer_tax_id}` : null, f.issuer_legal_name]
      .filter(Boolean)
      .join(" · ");
    if (issuer) for (const ln of wrap(issuer, COLS)) esc.line(ln);
    if (f.issuer_address) for (const ln of wrap(f.issuer_address, COLS)) esc.line(ln);
    const customer = [f.customer_name, f.customer_tax_id ? `RIF/CI ${f.customer_tax_id}` : null]
      .filter(Boolean)
      .join(" · ");
    if (customer) for (const ln of wrap(`Cliente: ${customer}`, COLS)) esc.line(ln);
    plain();
    esc.feed(1);
  }

  // ----- Nota de entrega (284, mirror of kitchen-ticket.ts) -----
  if (p.kind === "customer_ticket" && L.factura !== false && !p.fiscal && p.delivery_note) {
    const n = p.delivery_note;
    esc.align("center");
    med({ bold: true });
    esc.line(`NOTA DE ENTREGA N° ${n.number}`);
    plain();
    med();
    esc.line("No sustituye la factura");
    esc.align("left");
    const issuer = [n.issuer_tax_id ? `RIF ${n.issuer_tax_id}` : null, n.issuer_legal_name]
      .filter(Boolean)
      .join(" · ");
    if (issuer) for (const ln of wrap(issuer, COLS)) esc.line(ln);
    const customer = [n.customer_name, n.customer_tax_id ? `RIF/CI ${n.customer_tax_id}` : null]
      .filter(Boolean)
      .join(" · ");
    if (customer) for (const ln of wrap(`Cliente: ${customer}`, COLS)) esc.line(ln);
    plain();
    esc.feed(1);
  }

  // ----- Station header (158, mirror of kitchen-ticket.ts) -----
  if (L.estacion !== false && p.station_label) {
    esc.align("center");
    med({ bold: true });
    esc.line(`ESTACIÓN: ${p.station_label.toUpperCase()}`);
    plain();
    esc.feed(1);
  }

  esc.align("left");
  med();
  if (L.mesero !== false && p.waiter_name) {
    for (const ln of wrap(`Mesero: ${p.waiter_name}`, COLS)) esc.line(ln);
  }
  // Customer name: shown on every real ticket (caja, kitchen, modification)
  // whenever one was entered — lets the counter match bag to customer.
  // Kept in sync with kitchen-ticket.ts (a stale kind-filter here silently
  // dropped the name from bridge-printed comandas).
  if (L.cliente !== false && p.customer_name && p.kind !== "test") {
    for (const ln of wrap(`Cliente: ${p.customer_name}`, COLS)) esc.line(ln);
  }
  // Delivery contact for delivery orders. Phone stays on the customer copy
  // (the cashier confirms it), but the address prints on the kitchen copies
  // too so whoever hands the bag to the driver can see the destination.
  if (p.order_type === "delivery" && p.kind !== "test") {
    if (p.kind === "customer_ticket" && p.delivery_phone) {
      for (const ln of wrap(`Tel: ${p.delivery_phone}`, COLS)) esc.line(ln);
    }
    if (L.delivery_address !== false && p.delivery_address) {
      for (const ln of wrap(`Dir: ${p.delivery_address}`, COLS)) esc.line(ln);
    }
  }
  if (L.hora !== false) {
    esc.line(`Hora: ${formatTime(p.created_at)}`);
  }
  // Reprint time (0.9.0) + reprint number (0.9.11) — mirror of kitchen-ticket.ts.
  const reprintNo = reprintNumberLabel(L, p.meta);
  if (L.hora_reimpresion === true && p.meta?.reprint && p.meta.reprinted_at) {
    esc.line(`Reimpresión${reprintNo}: ${formatTime(p.meta.reprinted_at)}`);
  } else if (reprintNo) {
    esc.line(`Reimpresión${reprintNo}`);
  }
  // Reprinted by (0.9.1) — mirror of kitchen-ticket.ts.
  if (L.usuario_reimpresion === true && p.meta?.reprint && p.meta.reprinted_by) {
    for (const ln of wrap(`Reimpreso por: ${p.meta.reprinted_by}`, COLS)) esc.line(ln);
  }
  plain();

  med();
  esc.rule(COLS);
  plain();

  // Section separators (158, mirror of kitchen-ticket.ts). Empty map when
  // `sections` is absent → byte-identical legacy loop.
  const sectionAt = new Map();
  for (const s of p.sections ?? []) sectionAt.set(s.index, s.label);
  const allItems = p.items ?? [];
  // Swap lines are signed: old "-" (tachadas in raster mode), new "+" —
  // mirror of kitchen-ticket.ts. Unsigned elsewhere → legacy bytes.
  const printItem = (item, sign, struck) => {
    const qty = `${sign}${item.quantity}x `;
    const wrapped = wrap(item.name, COLS - qty.length);
    const money =
      L.item_prices !== false && p.kind === "customer_ticket" && p.financials && item.line_total != null
        ? formatMoney(item.line_total, p.financials.currency, usdSymbol)
        : null;
    const first = qty + (wrapped[0] ?? "");
    // Price rides the name line when it fits; long names keep the historic
    // price-on-its-own-line fallback (mirror of kitchen-ticket.ts).
    const inline = money !== null && first.length + 1 + money.length <= COLS;
    items({ bold: true });
    if (inline) {
      esc.text(first);
      items();
      esc.line(" ".repeat(COLS - first.length - money.length) + money);
      if (wrapped.length > 1) items({ bold: true });
    } else if (struck) {
      esc.text(sign).strike(true).line(first.slice(sign.length)).strike(false);
    } else {
      esc.line(first);
    }
    for (let i = 1; i < wrapped.length; i++) {
      if (struck) esc.text(" ".repeat(qty.length)).strike(true).line(wrapped[i]).strike(false);
      else esc.line(" ".repeat(qty.length) + wrapped[i]);
    }
    if (money !== null && !inline) {
      items();
      const pad = Math.max(1, COLS - money.length);
      esc.line(" ".repeat(pad) + money);
    }
    items();
    if (
      L.customizations !== false &&
      item.customizations &&
      item.customizations.length > 0
    ) {
      for (const c of item.customizations) {
        for (const ln of wrap(c, COLS - 2)) esc.line("  " + ln);
      }
    }
    if (L.item_notes !== false && item.notes && item.notes.trim()) {
      for (const ln of wrap(`Nota: ${item.notes.trim()}`, COLS - 2)) esc.line("  " + ln);
    }
    plain();
  };
  for (let itemIdx = 0; itemIdx < allItems.length; itemIdx++) {
    if (sectionAt.has(itemIdx)) {
      const label = sectionAt.get(itemIdx) ?? null;
      med();
      esc.rule(COLS);
      plain();
      med({ bold: true });
      esc.line(label ? `ESTACIÓN: ${label.toUpperCase()}` : "SIN ESTACIÓN");
      plain();
    }
    if (swap && itemIdx === 0) {
      for (const old of p.replaced_items ?? []) printItem(old, "- ", true);
    }
    printItem(allItems[itemIdx], swap ? "+ " : "", false);
  }

  // ----- Other-stations hint (158, mirror of kitchen-ticket.ts) -----
  if (
    L.estacion !== false &&
    L.otras_estaciones !== false &&
    p.other_stations_units != null &&
    p.other_stations_units > 0
  ) {
    const n = p.other_stations_units;
    med();
    esc.line(
      n === 1
        ? "+ 1 artículo en otra estación"
        : `+ ${n} artículos en otras estaciones`
    );
    plain();
  }

  if (L.notes !== false && p.notes && p.notes.trim()) {
    med();
    esc.rule(COLS);
    plain();
    med({ bold: true });
    esc.line("NOTA:");
    plain();
    med();
    for (const ln of wrap(p.notes.trim(), COLS)) esc.line(ln);
    plain();
  }

  if (p.kind === "customer_ticket" && p.financials) {
    const f = p.financials;
    med();
    esc.rule(COLS);
    plain();

    if (L.subtotal !== false) {
      esc.align("left");
      med();
      const row = (label, value) => {
        const v = formatMoney(value, f.currency, usdSymbol);
        const pad = Math.max(1, COLS - label.length - v.length);
        esc.line(label + " ".repeat(pad) + v);
      };
      row("Subtotal", f.subtotal);
      if (f.delivery_fee && f.delivery_fee > 0) row("Delivery", f.delivery_fee);
      // Matches kitchen-ticket.ts exactly: the charged tip is labeled
      // "(sugerida)" when the restaurant runs the propina-sugerida setting.
      if (f.tip && f.tip > 0) {
        row(f.tip_is_suggested ? `${tipWord} (${tipSuggested})` : tipWord, f.tip);
      }
      if (f.adjustment && f.adjustment !== 0) {
        // Matches kitchen-ticket.ts exactly: an EMPTY note falls back to
        // "Ajuste" too (`?.slice() || "Ajuste"`), not to a blank label.
        row(f.adjustment_note?.slice(0, 16) || "Ajuste", f.adjustment);
      }
      if (f.iva_surcharge && f.iva_surcharge > 0) {
        row(
          (f.iva_surcharge_percent != null
            ? `Recargo IVA ${f.iva_surcharge_percent}%`
            : "Recargo IVA"
          ).slice(0, 16),
          f.iva_surcharge
        );
      }
      plain();
    }

    // `total` line toggle (0.6.4), mirror of kitchen-ticket.ts.
    if (L.total !== false) {
      esc.align("center");
      big({ bold: true });
      // Plain figure when the dotted one won't fit (mirror of kitchen-ticket.ts).
      let totalLine = `TOTAL ${formatMoney(f.total, f.currency, usdSymbol)}`;
      if (totalLine.length > COLS_BIG) {
        totalLine = `TOTAL ${formatMoney(f.total, f.currency, usdSymbol, false)}`;
      }
      esc.line(totalLine.slice(0, COLS_BIG));
      plain();
    }

    // Impuestos incluidos (186) — disclosure rows INSIDE the total. Kept in
    // sync with kitchen-ticket.ts (both renderers consume the same payload).
    if (f.included_taxes && f.included_taxes.length > 0) {
      esc.align("left");
      med();
      for (const t of f.included_taxes) {
        const label = `Incluye ${t.label}`.slice(0, 20);
        const v = formatMoney(t.amount, f.currency, usdSymbol);
        const pad = Math.max(1, COLS - label.length - v.length);
        esc.line(label + " ".repeat(pad) + v);
      }
      plain();
    }

    // Propina sugerida (168) — optional block under the real total.
    if (
      L.propina_sugerida !== false &&
      f.suggested_tip != null &&
      f.suggested_tip > 0 &&
      f.total_with_suggested_tip != null
    ) {
      med();
      esc.rule(COLS);
      plain();
      esc.align("center");
      med({ bold: true });
      for (const ln of wrap(`${TIP_WORD} ${tipSuggested.toUpperCase()} (OPCIONAL)`, COLS)) {
        esc.line(ln);
      }
      plain();
      esc.align("left");
      med();
      const sugRow = (label, value) => {
        const v = formatMoney(value, f.currency, usdSymbol);
        const pad = Math.max(1, COLS - label.length - v.length);
        esc.line(label + " ".repeat(pad) + v);
      };
      // `propina_sugerida_monto` (0.6.6), mirror of kitchen-ticket.ts: hides
      // only the "Propina 10%" amount row.
      if (L.propina_sugerida_monto !== false) {
        sugRow(
          f.suggested_tip_percent != null
            ? `${tipWord} ${f.suggested_tip_percent}%`.slice(0, 16)
            : tipWord,
          f.suggested_tip
        );
      }
      plain();
      med({ bold: true });
      sugRow(`TOTAL CON ${TIP_WORD}`, f.total_with_suggested_tip);
      plain();
    }

    // FORMA DE PAGO — how the customer actually paid (one row per tender).
    // Re-synced with kitchen-ticket.ts in 168: this section had been missing
    // here, so bridge-driven printers silently omitted it (and Vuelto).
    if (L.forma_de_pago !== false && f.payments && f.payments.length > 0) {
      med();
      esc.rule(COLS);
      plain();
      esc.align("center");
      med({ bold: true });
      esc.line("FORMA DE PAGO");
      plain();
      esc.align("left");
      med();
      for (const pay of f.payments) {
        const v = formatMoney(pay.amount, pay.currency, usdSymbol);
        // Reserve the value's width; wrap a long label across lines so the
        // amount never collides with it.
        const labelWidth = Math.max(1, COLS - v.length - 1);
        const wrapped = wrap(pay.label, labelWidth);
        const first = wrapped[0] ?? "";
        const pad = Math.max(1, COLS - first.length - v.length);
        esc.line(first + " ".repeat(pad) + v);
        for (let i = 1; i < wrapped.length; i++) esc.line(wrapped[i]);
      }
      if (f.change && f.change > 0) {
        const v = formatMoney(f.change, f.currency, usdSymbol);
        const label = "Vuelto";
        const pad = Math.max(1, COLS - label.length - v.length);
        esc.line(label + " ".repeat(pad) + v);
        // Vuelto dividido: what left the drawer in each currency.
        for (const part of f.change_breakdown || []) {
          const pv = formatMoney(part.amount, part.currency, usdSymbol);
          const pl = changePartLabel(part.currency, usdSymbol);
          esc.line(pl + " ".repeat(Math.max(1, COLS - pl.length - pv.length)) + pv);
        }
      }
      // A line to sign on the copy the restaurant keeps, the signer's name
      // under the caption. Mirrors src/lib/printing/templates/kitchen-ticket.ts.
      const signatureBlock = (caption, signer) => {
        esc.feed(2);
        esc.align("center");
        esc.line("_".repeat(Math.max(10, COLS - 8)));
        esc.line(caption);
        if (signer) for (const ln of wrap(signer, COLS)) esc.line(ln);
        esc.align("left");
      };
      // Fiado (0.6.9): the customer signs as proof of the debt.
      const credits = f.payments.filter((pay) => pay.credit);
      if (credits.length > 0) {
        signatureBlock(
          SIGNATURE_LABEL,
          credits.map((pay) => (pay.credit_customer_name || "").trim()).find((n) => !!n),
        );
      }
      // Cortesía: the cajero signs for what was given away.
      const courtesies = f.payments.filter((pay) => pay.courtesy);
      if (courtesies.length > 0) {
        signatureBlock(
          CASHIER_SIGNATURE_LABEL,
          courtesies.map((pay) => (pay.courtesy_signer_name || "").trim()).find((n) => !!n),
        );
      }
      plain();
    }

    if (L.currency_table !== false && f.totals_by_currency && f.totals_by_currency.length > 0) {
      const order = ["USD", "VES", "COP"];
      // Per-column toggles: a hidden currency drops out and the table
      // re-flows to the remaining columns (colWidth below follows cells).
      const hiddenByToggle = {
        USD: L.currency_table_usd === false,
        VES: L.currency_table_ves === false,
        COP: L.currency_table_cop === false,
      };
      const cells = order
        .filter((cur) => !hiddenByToggle[cur])
        .map((cur) => f.totals_by_currency.find((t) => t.currency === cur))
        .filter(Boolean);

      // Second value row: same currencies, suggested tip included. Same gates
      // as the suggestion block above, and only when every column has a figure.
      const tipRow =
        L.propina_sugerida !== false &&
        f.suggested_tip != null &&
        f.suggested_tip > 0 &&
        f.totals_by_currency_with_tip
          ? cells.map((c) =>
              f.totals_by_currency_with_tip.find((t) => t.currency === c.currency)
            )
          : [];
      const withTip = tipRow.every((c) => !!c) ? tipRow : [];

      if (cells.length > 0) {
        med();
        esc.rule(COLS);
        plain();
        esc.align("center");
        med({ bold: true });
        esc.line("TOTAL EN MONEDAS");
        plain();

        // Dotted in even columns when every figure leaves a gap; else columns
        // sized to their widest dotted figure with the rest shared as gaps;
        // plain in even columns only when even that won't fit. All or
        // nothing (mirror of kitchen-ticket.ts).
        const rows = withTip.length > 0 ? [cells, withTip] : [cells];
        const dotted = (c) => formatMoney(c.amount, c.currency, usdSymbol);
        const colWidth = Math.floor(COLS / cells.length);
        let widths = cells.map(() => colWidth);
        let group = rows.every((r) => r.every((c) => dotted(c).length < colWidth));
        if (!group) {
          const need = cells.map((c, i) =>
            Math.max(c.currency.length, ...rows.map((r) => dotted(r[i]).length)),
          );
          const spare = COLS - need.reduce((a, b) => a + b, 0);
          if (spare >= cells.length - 1) {
            const n = cells.length;
            widths = need.map((w, i) => w + Math.floor(spare / n) + (i < spare % n ? 1 : 0));
            group = true;
          }
        }
        const valueRow = (row) =>
          row
            .map((c, i) =>
              centerIn(formatMoney(c.amount, c.currency, usdSymbol, group), widths[i]),
            )
            .join("");
        esc.align("left");
        med({ bold: true });
        esc.line(cells.map((c, i) => centerIn(c.currency, widths[i])).join(""));
        if (withTip.length > 0) {
          med({ bold: true });
          esc.line(`SIN ${TIP_WORD}`);
        }
        med();
        esc.line(valueRow(cells));
        if (withTip.length > 0) {
          med({ bold: true });
          esc.line(
            (f.suggested_tip_percent != null
              ? `CON ${TIP_WORD} ${f.suggested_tip_percent}%`
              : `CON ${TIP_WORD}`
            ).slice(0, COLS)
          );
          med();
          esc.line(valueRow(withTip));
        }
        plain();
      }
    }

    // The rate the Bs/COP figures above were computed at. Printed so the
    // customer's copy carries the quote, not just the result.
    if (f.rate_line) {
      esc.align("center");
      plain();
      esc.line(f.rate_line);
    }
  }

  if (L.restaurant_footer !== false) {
    med();
    esc.rule(COLS);
    plain();
    esc.align("center");
    med();
    for (const ln of wrap(p.restaurant_name, COLS)) esc.line(ln);
    plain();
  }

  // Pin the line spacing before the tail so `feed_before_cut` is a constant
  // physical distance (0.5.7). Left to ride on the body spacing it scaled with
  // `text_size` — 28 mm at "pequeno" vs 70 mm at "grande" for the same "6" —
  // so a printer whose head-to-cutter gap needed ~30 mm clipped its footer at
  // the maximum setting on a small-text ticket. Mirror of the app renderer;
  // bridges on 0.5.6 and older still scale the tail with the text size.
  esc.lineSpacing(FEED_CUT_LINE_DOTS);
  esc.feed(settings.feed_before_cut ?? 3);
  esc.cut();
  // After the cut so the sound announces a finished, tearable ticket.
  // Kept in sync with src/lib/printing/templates/kitchen-ticket.ts.
  if ((settings.beep ?? 0) > 0) esc.beep(settings.beep);
  return esc.build();
}
