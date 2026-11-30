import { getAppClient } from "./client";

export interface SheetChatContext {
  label: string;
  data: {
    documentId: string;
    sheetId: string;
    ranges?: string[];
  };
}

// Existing installations can still use the pinned public SDK. A linked SDK
// checkout exposes the new method and Desktop language subscription.
export async function floatingChatClient() {
  const app = await getAppClient();
  const view: typeof app.view & {
    openFloatingThread?: (options?: { context?: SheetChatContext }) => Promise<void>;
  } = app.view;
  const { locale } = app as typeof app & {
    locale?: { lang: { subscribe(listener: (lang: string) => void): () => void } };
  };
  return {
    open: view.openFloatingThread?.bind(view),
    language: locale?.lang,
  };
}

export function floatingChatCopy(language: string) {
  return language.split("-")[0] === "ru"
    ? {
        open: "Открыть плавающий чат",
        write: "Написать агенту",
        failed: "Не удалось открыть плавающий чат.",
        selection: "Выделение",
      }
    : {
        open: "Open floating chat",
        write: "Write to agent",
        failed: "Could not open the floating chat.",
        selection: "Selection",
      };
}

export function chatContextLabel(value: string, fallback: string) {
  const plain = value.replace(/\p{Cc}/gu, " ").trim();
  const chars = Array.from(plain || fallback);
  return chars.length <= 160 ? chars.join("") : chars.slice(0, 159).join("") + "…";
}
