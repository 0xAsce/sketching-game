import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "SCC Sketch Relay — Draw, pass, laugh",
  description: "Start Coding Club's multiplayer drawing relay game.",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
