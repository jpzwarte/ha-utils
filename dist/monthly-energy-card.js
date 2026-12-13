/**
 * Monthly energy card: kWh per month of the current year, from Home Assistant's long-term
 * statistics of a cumulative energy sensor (such as a Zaptec charger's energy meter), drawn with
 * Home Assistant's own ECharts component (ha-chart-base) in the style of the Energy dashboard's
 * "Electricity" and "Gas consumption" cards.
 *
 *   type: custom:monthly-energy-card
 *   entity: sensor.zaptec_go_2_energy_meter   # a sensor with state_class total_increasing
 *   title: Laadpaal                           # optional, default "Energie per maand"
 *   offsets:                                  # optional: kWh missing from the statistics, per month
 *     "2026-04": 171.023
 */

const MONTHS = ["jan", "feb", "mrt", "apr", "mei", "jun", "jul", "aug", "sep", "okt", "nov", "dec"];
const DEFAULT_TITLE = "Energie per maand";
// Statistics are compiled hourly, so refreshing more often gains nothing.
const REFRESH_MS = 10 * 60e3;
// Bar colour: [css variable, fallback], the same as the Energy dashboard's electricity cards.
const COLOR = ["--energy-grid-consumption-color", "#488fc2"];

// Same layout as the Energy dashboard graph cards (hui-energy-usage-graph-card).
const STYLE = `
  ha-card { height: 100%; }
  .card-header {
    display: flex; justify-content: space-between; align-items: center; padding-bottom: 0; gap: 8px;
  }
  .heading { display: flex; flex-direction: column; min-width: 0; }
  .subtitle {
    font-size: var(--ha-font-size-m, 14px); line-height: 1.4; color: var(--secondary-text-color);
  }
  .chip {
    font-size: var(--ha-font-size-m, 14px); font-weight: var(--ha-font-weight-medium, 500);
    padding: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
    border-radius: var(--ha-border-radius-md, 8px); border: 1px solid var(--divider-color);
    white-space: nowrap; font-variant-numeric: tabular-nums;
  }
  .content { padding: 0 16px 16px; }
  .empty { padding: 16px 0 8px; color: var(--secondary-text-color); line-height: 1.5; }
`;

let chartLoader;

/** ha-chart-base is lazy-loaded by HA; load it via a card that uses it if it isn't there yet. */
function loadChart() {
  if (customElements.get("ha-chart-base")) return Promise.resolve();
  chartLoader ??= (async () => {
    const helpers = await window.loadCardHelpers?.();
    await helpers?.createCardElement({ type: "statistics-graph", entities: [] });
    await customElements.whenDefined("ha-chart-base");
  })();
  return chartLoader;
}

class MonthlyEnergyCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._months = null; // kWh per month, January up to the current month
    this._error = null;
    this._fetchedAt = 0;
    this._fetching = false;
    this._dark = null;
  }

  static getStubConfig(hass) {
    const energy = Object.values(hass?.states || {}).filter(
      (s) =>
        s.entity_id.startsWith("sensor.") &&
        s.attributes.device_class === "energy" &&
        ["total", "total_increasing"].includes(s.attributes.state_class)
    );
    // Session sensors reset after every session and can miss the last reading of one, so the
    // charger's cumulative meter is the better source.
    const notSession = energy.filter((s) => !s.entity_id.includes("session"));
    const pick =
      notSession.find((s) => s.entity_id.includes("energy_meter")) ||
      notSession.find((s) => s.entity_id.includes("zaptec")) ||
      notSession[0] ||
      energy[0];
    return { entity: pick?.entity_id || "" };
  }

  setConfig(config) {
    if (!config.entity) throw new Error("Kies een energiesensor (entity).");
    for (const [key, kwh] of Object.entries(config.offsets || {})) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(key) || !Number.isFinite(kwh)) {
        throw new Error(`Ongeldige offset ${key}: gebruik "JJJJ-MM": kWh.`);
      }
    }
    this._config = { title: DEFAULT_TITLE, ...config };
    this._months = null;
    this._error = null;
    this._fetchedAt = 0;
    if (this._hass) {
      this._render();
      this._update();
    }
  }

  set hass(hass) {
    this._hass = hass;
    if (this._chart) this._chart.hass = hass;
    this._update();
  }

  connectedCallback() {
    loadChart().then(() => this._render());
  }

  getCardSize() {
    return 5;
  }

  getGridOptions() {
    return { columns: 12, min_columns: 6, rows: 5, min_rows: 4 };
  }

  _update() {
    if (!this._config) return;
    // The bar colour comes from the theme: redraw when it switches between light and dark.
    const dark = Boolean(this._hass.themes?.darkMode);
    if (dark !== this._dark) {
      this._dark = dark;
      this._render();
    }
    if (!this._fetching && Date.now() - this._fetchedAt > REFRESH_MS) this._fetch();
  }

  // --- data ---------------------------------------------------------------

  _monthOf(date) {
    // The statistics are grouped by month in Home Assistant's time zone.
    const tz = this._hass.config?.time_zone;
    const parts = new Intl.DateTimeFormat("en", { year: "numeric", month: "numeric", timeZone: tz }).formatToParts(date);
    const get = (type) => Number(parts.find((p) => p.type === type).value);
    return { year: get("year"), month: get("month") - 1 };
  }

  async _fetch() {
    this._fetching = true;
    this._fetchedAt = Date.now();
    const id = this._config.entity;
    const now = this._monthOf(new Date());
    try {
      const result = await this._hass.callWS({
        type: "recorder/statistics_during_period",
        start_time: new Date(now.year, 0, 1).toISOString(),
        end_time: new Date(now.year + 1, 0, 1).toISOString(),
        statistic_ids: [id],
        period: "month",
        types: ["change"],
        units: { energy: "kWh" },
      });
      const rows = result[id] || [];
      const months = Array(now.month + 1).fill(0);
      for (const row of rows) {
        const { year, month } = this._monthOf(new Date(row.start));
        if (year === now.year && month < months.length) months[month] += row.change || 0;
      }
      for (const [key, kwh] of Object.entries(this._config.offsets || {})) {
        const [year, month] = key.split("-").map(Number);
        if (year === now.year && month <= months.length) months[month - 1] += kwh;
      }
      this._months = rows.length ? months : [];
      this._year = now.year;
      this._error = null;
    } catch (err) {
      this._error = err?.message || String(err);
    } finally {
      this._fetching = false;
      this._render();
    }
  }

  // --- formatting ---------------------------------------------------------

  // The card's texts are Dutch, so numbers and months are formatted in Dutch as well.
  _kwh(value, decimals = 0) {
    const text = value.toLocaleString("nl-NL", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    return `${text} kWh`;
  }

  _monthName(index) {
    return new Date(2000, index, 1).toLocaleDateString("nl-NL", { month: "long" });
  }

  /** A theme colour as #rrggbb, so an alpha suffix can be added like the Energy cards do. */
  _color([variable, fallback]) {
    const value = getComputedStyle(this).getPropertyValue(variable).trim() || fallback;
    const ctx = (MonthlyEnergyCard._ctx ??= document.createElement("canvas").getContext("2d"));
    ctx.fillStyle = fallback;
    ctx.fillStyle = value;
    return /^#[0-9a-f]{6}$/i.test(ctx.fillStyle) ? ctx.fillStyle : fallback;
  }

  // --- rendering ----------------------------------------------------------

  _render() {
    if (!this._config || !this._hass) return;

    if (!this._card) {
      this.shadowRoot.innerHTML = `
        <style>${STYLE}</style>
        <ha-card>
          <div class="card-header">
            <div class="heading"><span class="title"></span><span class="subtitle"></span></div>
            <span class="chip" hidden></span>
          </div>
          <div class="content"></div>
        </ha-card>`;
      this._card = this.shadowRoot.querySelector("ha-card");
    }
    const root = this.shadowRoot;
    const chip = root.querySelector(".chip");
    const subtitle = root.querySelector(".subtitle");
    const content = root.querySelector(".content");
    root.querySelector(".title").textContent = this._config.title;

    const months = this._months;
    if (this._error || !months?.length) {
      const state = this._hass.states[this._config.entity];
      chip.hidden = true;
      subtitle.textContent = "";
      this._chart = null;
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = this._error
        ? `Statistieken konden niet worden geladen: ${this._error}`
        : months === null
          ? "Laden…"
          : state
            ? `Geen statistieken voor ${this._config.entity} dit jaar. De sensor heeft state_class total_increasing nodig.`
            : `Entiteit ${this._config.entity} niet gevonden.`;
      content.replaceChildren(empty);
      return;
    }

    const last = months.length - 1;
    const total = months.reduce((sum, value) => sum + value, 0);
    subtitle.textContent = `${last === 0 ? MONTHS[0] : `${MONTHS[0]} t/m ${MONTHS[last]}`} ${this._year}`;
    chip.hidden = false;
    chip.textContent = this._kwh(total);
    chip.title = `Totaal ${this._year}`;

    if (!customElements.get("ha-chart-base")) return; // connectedCallback renders again once loaded.

    if (!this._chart || !this._chart.isConnected) {
      this._chart = document.createElement("ha-chart-base");
      this._chart.setAttribute("chart-type", "bar");
      content.replaceChildren(this._chart);
    }
    this._chart.hass = this._hass;
    this._chart.data = this._series(months);
    this._chart.options = this._options();
  }

  _series(months) {
    const color = this._color(COLOR);
    const last = months.length - 1;
    return [
      {
        id: "energy",
        type: "bar",
        name: "Energie",
        cursor: "default",
        barMaxWidth: 50,
        color: `${color}7F`,
        itemStyle: { borderColor: color },
        // Later months of the year stay empty; the current month is drawn solid.
        data: MONTHS.map((_, i) =>
          i <= last
            ? { value: months[i], itemStyle: { borderRadius: [4, 4, 0, 0], ...(i === last ? { color } : {}) } }
            : { value: null }
        ),
      },
    ];
  }

  _options() {
    return {
      xAxis: {
        type: "category",
        data: MONTHS,
        axisTick: { alignWithLabel: true },
      },
      yAxis: {
        type: "value",
        name: "kWh",
        nameGap: 2,
        nameTextStyle: { align: "left" },
        splitLine: { show: true },
        axisLabel: { formatter: (value) => value.toLocaleString("nl-NL") },
      },
      grid: { top: 15, bottom: 0, left: 1, right: 1, containLabel: true },
      tooltip: {
        trigger: "axis",
        formatter: (params) => this._tooltip(params),
      },
    };
  }

  /**
   * ha-chart-base renders the formatter's result with Lit, which escapes strings (HA's own cards
   * return Lit templates), so the tooltip is returned as a DOM node.
   */
  _tooltip(params) {
    const item = (Array.isArray(params) ? params : [params])[0];
    const value = this._months?.[item?.dataIndex];
    if (value === undefined) return "";
    const el = (tag, text, style) => {
      const node = document.createElement(tag);
      if (text) node.textContent = text;
      if (style) node.style.cssText = style;
      return node;
    };
    const marker = el("span", "", "display:inline-block;margin-right:4px;border-radius:10px;width:10px;height:10px;");
    marker.style.backgroundColor = this._color(COLOR);
    const line = el("div");
    line.append(marker, el("b", this._kwh(value, 1)));
    const root = el("div");
    root.append(el("div", `${this._monthName(item.dataIndex)} ${this._year}`, "font-weight:500;margin-bottom:4px"), line);
    return root;
  }
}

customElements.define("monthly-energy-card", MonthlyEnergyCard);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "monthly-energy-card",
  name: "Energie per maand",
  description: "kWh per maand van dit jaar, bijvoorbeeld geladen door een laadpaal.",
  preview: true,
});
