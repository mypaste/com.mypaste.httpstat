/**
 * The host's surface bridge, as seen from inside the HTTP timing page.
 *
 * The document runs in a sandboxed frame with an opaque origin and holds no
 * host binding: it can read the invoked item, receive the application's
 * resolved theme, ask the host to copy text, close the container, and invoke
 * one of its own package's internal commands (D-1084). The probe itself runs
 * in this package's Go runtime; the page never opens a socket of its own.
 * Every request carries exactly the fields it needs.
 *
 * D-1252: the page's working state crosses a detach through the host. A detach
 * asks this document for it through one message, answered with the channel's
 * standard result; a window opened with a draft delivers it right after the
 * menu notice. The bridge carries the value; the page decides what it means.
 */

export type SurfaceTextItem = { kind: "text"; title: string; text: string };

export interface BridgeResult {
  ok: boolean;
  id?: number;
  message?: string;
}

interface ResultMessage extends BridgeResult {
  requestId: number;
  output?: string;
}

export interface SurfaceDelivery {
  item: SurfaceTextItem;
}

export interface InvokeResult extends BridgeResult {
  output?: string;
}

export interface SurfaceBridge {
  readonly delivery: SurfaceDelivery | null;
  /** Registers the one receiver for the delivery; it fires at most once. */
  onItem(listener: (delivery: SurfaceDelivery) => void): void;
  /**
   * True once the host mounted this page as a settings menu page (D-1234):
   * it has no item, so the reader types a URL and the copy records the
   * report; the probe command stays available.
   */
  readonly menu: boolean;
  /** Registers the one receiver for the menu notice; at most once. */
  onMenu(listener: () => void): void;
  /**
   * Registers where this page's working state comes from (D-1252): a detach
   * asks for it through one draft message and the page answers synchronously
   * with the channel's standard result carrying the value. Returning null
   * means there is nothing to carry.
   */
  setDraftProvider(provider: (() => unknown) | null): void;
  /**
   * Registers the one receiver for the draft a detach carried into this window
   * (D-1252). The host delivers it once, right after the menu notice, and a
   * receiver registered after that still learns what was carried.
   */
  onDraft(listener: (draft: unknown) => void): void;
  /** Runs one internal command of this package against `text`. */
  invoke(pluginId: string, commandId: string, text: string): Promise<InvokeResult>;
  copy(text: string): Promise<BridgeResult>;
  /** Asks the host to close the surface; the page owns the whole card (D-1097). */
  close(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The host's first message to a menu page, before the theme (D-1234). */
function isMenuMode(data: unknown): boolean {
  return isRecord(data) && data.v === 1 && data.type === "menu";
}

/**
 * The host asks a mounted page for its working state before a detach opens the
 * menu's window (D-1252). The page answers with the channel's standard result,
 * so the ask and every other request share one reply shape.
 */
function isDraftAsk(data: unknown): data is { v: 1; type: "draft"; requestId: number } {
  return isRecord(data) && data.v === 1 && data.type === "draft" &&
    typeof data.requestId === "number";
}

/**
 * The host hands a window's page the draft a detach carried in, right after
 * the menu notice (D-1252). The page knows it is a menu page before this
 * arrives, so a receiver registered during mount already listens for it.
 */
function isDraftDelivery(data: unknown): data is {
  v: 1;
  type: "draft";
  value: unknown;
} {
  return isRecord(data) && data.v === 1 && data.type === "draft" && "value" in data;
}

/** The application's resolved colour scheme (D-1042). */
type SurfaceScheme = "light" | "dark";

/** Resolved host tokens; keys are the host's CSS names without `--` (D-1043). */
type SurfaceTokens = Record<string, string>;

interface ParsedTheme {
  scheme: SurfaceScheme;
  tokens: SurfaceTokens;
}

/** The only shape a token name may take once it is prefixed with `--mp-`. */
const TOKEN_NAME = /^[a-z][a-z0-9-]*$/;

function parseTheme(data: unknown): ParsedTheme | null {
  if (!isRecord(data) || data.v !== 1 || data.type !== "theme") return null;
  if (data.scheme !== "light" && data.scheme !== "dark") return null;
  const tokens: SurfaceTokens = {};
  if (isRecord(data.tokens)) {
    for (const [name, value] of Object.entries(data.tokens)) {
      if (!TOKEN_NAME.test(name)) continue;
      if (typeof value !== "string" || value === "" || value.length > 160) continue;
      tokens[name] = value;
    }
  }
  return { scheme: data.scheme, tokens };
}

function applyTheme(theme: ParsedTheme): void {
  const root = document.documentElement;
  root.dataset.scheme = theme.scheme;
  for (const [name, value] of Object.entries(theme.tokens)) {
    root.style.setProperty(`--mp-${name}`, value);
  }
}

function parseTextItem(value: unknown): SurfaceTextItem | null {
  if (!isRecord(value) || value.kind !== "text" ||
    typeof value.title !== "string" || typeof value.text !== "string") {
    return null;
  }
  return { kind: "text", title: value.title, text: value.text };
}

function parseItem(data: unknown): SurfaceTextItem | null {
  if (!isRecord(data) || data.v !== 1 || data.type !== "item") return null;
  return parseTextItem(data.item);
}

/**
 * connectSurface wires the bridge and tells the host the document is ready.
 * The host delivers the item only after that, so a document that renders first
 * and asks later would race a host that already delivered.
 */
export function connectSurface(): SurfaceBridge {
  let delivery: SurfaceDelivery | null = null;
  const listeners: ((delivery: SurfaceDelivery) => void)[] = [];
  const menuListeners: (() => void)[] = [];
  const pending = new Map<number, (result: ResultMessage) => void>();
  let nextRequest = 1;
  let delivering = false;
  let menu = false;
  // Draft carry (D-1252): where the page's working state comes from, the
  // receivers for a draft a detach carried in, and the last one for a receiver
  // that registered after the delivery landed.
  let draftProvider: (() => unknown) | null = null;
  const draftListeners: ((draft: unknown) => void)[] = [];
  let carriedDraft: unknown = null;
  let draftDelivered = false;

  function post(message: unknown): void {
    parent.postMessage(message, "*");
  }

  function request(message: Record<string, unknown>): Promise<ResultMessage> {
    const requestId = nextRequest++;
    return new Promise((resolve) => {
      pending.set(requestId, resolve);
      post({ ...message, v: 1, requestId });
    });
  }

  function deliver(item: SurfaceTextItem): void {
    if (delivering) return;
    delivering = true;
    delivery = { item };
    for (const listener of listeners) listener(delivery);
    listeners.length = 0;
  }

  window.addEventListener("message", (event: MessageEvent) => {
    const data: unknown = event.data;
    if (isMenuMode(data)) {
      menu = true;
      for (const listener of menuListeners.splice(0)) listener();
      return;
    }
    if (isDraftAsk(data)) {
      // Answered in this same turn, from memory: a detach cannot wait for a
      // runtime round-trip, and the provider must never start a request.
      post({
        v: 1,
        type: "result",
        requestId: data.requestId,
        ok: true,
        value: draftProvider ? draftProvider() : null,
      });
      return;
    }
    if (isDraftDelivery(data)) {
      // The host delivers the carried draft once, after the menu notice and
      // before the theme; a duplicate cannot overwrite what was applied.
      if (draftDelivered) return;
      draftDelivered = true;
      carriedDraft = data.value;
      for (const listener of draftListeners.splice(0)) listener(carriedDraft);
      return;
    }
    const item = parseItem(data);
    if (item) {
      deliver(item);
      return;
    }
    const theme = parseTheme(data);
    if (theme) {
      applyTheme(theme);
      return;
    }
    if (!isRecord(data) || data.v !== 1 || data.type !== "result") return;
    if (typeof data.requestId !== "number") return;
    const resolve = pending.get(data.requestId);
    if (!resolve) return;
    pending.delete(data.requestId);
    resolve({
      requestId: data.requestId,
      ok: data.ok === true,
      id: typeof data.id === "number" ? data.id : undefined,
      message: typeof data.message === "string" ? data.message : undefined,
      output: typeof data.output === "string" ? data.output : undefined,
    });
  });

  post({ v: 1, type: "ready" });

  return {
    get delivery() {
      return delivery;
    },
    onItem(listener) {
      if (delivery) {
        listener(delivery);
        return;
      }
      listeners.push(listener);
    },
    get menu() {
      return menu;
    },
    onMenu(listener) {
      if (menu) listener();
      else menuListeners.push(listener);
    },
    setDraftProvider(provider) {
      draftProvider = provider;
    },
    onDraft(listener) {
      if (draftDelivered) {
        listener(carriedDraft);
        return;
      }
      draftListeners.push(listener);
    },
    async invoke(pluginId, commandId, text) {
      const result = await request({ type: "invoke", pluginId, commandId, text });
      return { ok: result.ok, id: result.id, message: result.message, output: result.output };
    },
    async copy(text) {
      const result = await request({ type: "copy", text });
      return { ok: result.ok, id: result.id, message: result.message };
    },
    close() {
      post({ v: 1, type: "close" });
    },
  };
}
