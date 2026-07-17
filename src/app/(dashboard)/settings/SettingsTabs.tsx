"use client";

import { useState, type ReactNode } from "react";
import { cx } from "@/components/ui";

/**
 * Settings information architecture (V6.75 §D). The page was a ~6000px wall of
 * twelve panels; grouping them into four tabbed sections means any control is
 * one screen away instead of a scroll-hunt. All sections stay mounted (hidden,
 * not unmounted) so in-progress edits in the big markdown/JSON editors survive
 * a tab switch. The tab bar reuses the Intercepts layout-tab language (serif
 * italic + underline sheen) so the surfaces read as one system.
 */

export type SettingsTabKey = "profile" | "filtering" | "schedule" | "system";

const TABS: { key: SettingsTabKey; label: string }[] = [
  { key: "profile", label: "Profile" },
  { key: "filtering", label: "Filtering" },
  { key: "schedule", label: "Schedule" },
  { key: "system", label: "System" },
];

export function SettingsTabs({
  initialTab = "profile",
  sections,
}: {
  initialTab?: SettingsTabKey;
  sections: Record<SettingsTabKey, ReactNode>;
}) {
  const [tab, setTab] = useState<SettingsTabKey>(initialTab);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex gap-1 border-b" style={{ borderColor: "var(--pg-rule-faint)" }}>
        {TABS.map((t) => {
          const on = t.key === tab;
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => setTab(t.key)}
              className="relative flex cursor-pointer flex-col items-center px-4 pb-3 pt-1"
            >
              <span
                className={cx(
                  "whitespace-nowrap font-serif text-[19px] italic transition-colors",
                  on ? "text-platinum" : "text-dim hover:text-mid",
                )}
              >
                {t.label}
              </span>
              <span
                className="absolute inset-x-3.5 bottom-[-1px] h-[1.5px]"
                style={{
                  background: on
                    ? "linear-gradient(90deg,transparent,var(--color-body),transparent)"
                    : "transparent",
                }}
              />
            </button>
          );
        })}
      </div>

      {TABS.map((t) => (
        <div key={t.key} className={cx(t.key === tab ? "block" : "hidden")}>
          {sections[t.key]}
        </div>
      ))}
    </div>
  );
}
