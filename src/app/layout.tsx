import type { Metadata } from "next";
import { Cormorant, Hanken_Grotesk, JetBrains_Mono } from "next/font/google";
import "./globals.css";

// Display / "falcon" voice — the wordmark, page titles, the score numeral,
// italic taglines. Light serif; needs italic.
const cormorant = Cormorant({
  variable: "--font-cormorant",
  subsets: ["latin"],
  display: "swap",
  style: ["normal", "italic"],
  fallback: ["Cormorant Garamond", "Georgia", "serif"],
});

// UI / "operator" voice — body, names, prose. Grotesque sans.
const hanken = Hanken_Grotesk({
  variable: "--font-hanken",
  subsets: ["latin"],
  display: "swap",
  fallback: ["ui-sans-serif", "system-ui", "sans-serif"],
});

// "Instrument" voice — all telemetry: labels, counts, timestamps, figures.
const jetbrainsMono = JetBrains_Mono({
  variable: "--font-jetbrains-mono",
  subsets: ["latin"],
  display: "swap",
  fallback: ["ui-monospace", "SF Mono", "Menlo", "monospace"],
});

export const metadata: Metadata = {
  title: {
    default: "Peregrine",
    template: "%s · Peregrine",
  },
  description:
    "Peregrine watches the field from altitude and strikes the instant a role fits — pre-scored, with rationale, on your phone in minutes.",
  applicationName: "Peregrine",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${cormorant.variable} ${hanken.variable} ${jetbrainsMono.variable} h-full antialiased`}
    >
      <body className="flex min-h-full flex-col font-sans text-body">
        {children}
      </body>
    </html>
  );
}
