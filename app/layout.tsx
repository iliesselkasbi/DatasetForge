import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

const description =
  "Turn sensitive documents into training data you can trust — extraction, OCR, PII scrubbing with human review, near-dedup, quality scoring, and provenance, entirely in your browser. No uploads.";

export const metadata: Metadata = {
  title: "DatasetForge — Local-first dataset builder",
  description,
  keywords: [
    "dataset builder",
    "LLM training data",
    "PII redaction",
    "OCR",
    "local-first",
    "Alpaca",
    "ShareGPT",
    "JSONL",
  ],
  openGraph: {
    title: "DatasetForge — Local-first dataset builder",
    description,
    type: "website",
    images: [{ url: "/og.png", width: 1200, height: 630, alt: "DatasetForge landing page" }],
  },
  twitter: {
    card: "summary_large_image",
    title: "DatasetForge — Local-first dataset builder",
    description,
    images: ["/og.png"],
  },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
