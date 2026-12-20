import { createContext, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { preference, resolveLanguage, resolveTheme, theme, type Language, type Preference, type Theme } from "./locale";
import { chinese, english, type Message } from "./messages";

type LanguageSetting = { preference: Preference; resolved: Language };
declare global {
  interface Window { __PIER_LANGUAGE__?: LanguageSetting }
}

// Native windows receive the saved preference before React renders. The browser
// preview keeps its own settings and never changes the desktop configuration.
function read(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function initialLanguage(): LanguageSetting {
  if (isTauri() && window.__PIER_LANGUAGE__) return window.__PIER_LANGUAGE__;
  const choice = preference(read("pier.language"));
  return { preference: choice, resolved: resolveLanguage(choice, navigator.language) };
}

type Display = {
  t: (message: Message) => string;
  zh: boolean;
  locale: "zh-CN" | "en-US";
  language: Preference;
  appearance: Theme;
  saving: boolean;
  setLanguage: (value: Preference) => Promise<void>;
  setTheme: (value: Theme) => void;
};

export const DisplayContext = createContext<Display | null>(null);

export function useI18n() {
  const display = useContext(DisplayContext);
  if (!display) throw new Error("Missing display provider");
  return display;
}

export function DisplayProvider({ children }: { children: ReactNode }) {
  const [language, apply] = useState(initialLanguage);
  const [saving, setSaving] = useState(false);
  const [appearance, setAppearance] = useState(() => theme(read("pier.theme")));
  const zh = language.resolved === "zh";
  const locale = zh ? "zh-CN" : "en-US";

  useLayoutEffect(() => { document.documentElement.lang = locale; }, [locale]);
  useLayoutEffect(() => {
    const system = window.matchMedia("(prefers-color-scheme: light)");
    const update = () => { document.documentElement.dataset.theme = resolveTheme(appearance, system.matches); };
    update();
    if (appearance !== "system") return;
    system.addEventListener("change", update);
    return () => system.removeEventListener("change", update);
  }, [appearance]);
  useEffect(() => {
    if (isTauri() || language.preference !== "system") return;
    const update = () => apply({ preference: "system", resolved: resolveLanguage("system", navigator.language) });
    window.addEventListener("languagechange", update);
    return () => window.removeEventListener("languagechange", update);
  }, [language.preference]);

  async function setLanguage(choice: Preference) {
    setSaving(true);
    try {
      let resolved: Language;
      if (isTauri()) {
        resolved = await invoke<Language>("set_language", { language: choice });
      } else {
        localStorage.setItem("pier.language", choice);
        resolved = resolveLanguage(choice, navigator.language);
      }
      apply({ preference: choice, resolved });
    } finally {
      setSaving(false);
    }
  }
  function setTheme(next: Theme) {
    localStorage.setItem("pier.theme", next);
    setAppearance(next);
  }

  return <DisplayContext.Provider value={{
    t: zh ? chinese : english, zh, locale, language: language.preference, appearance, saving, setLanguage, setTheme,
  }}>{children}</DisplayContext.Provider>;
}
