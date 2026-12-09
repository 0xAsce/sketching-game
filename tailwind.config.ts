import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./app/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        "scc-bg":      "#171030",
        "scc-card":    "#241a45",
        "scc-purple":  "#7a1ee6",
        "scc-purple2": "#9455ff",
        "scc-purple3": "#c29fff",
        "scc-accent":  "#a877ff",
      },
      fontFamily: {
        sans: ["Roboto", "Helvetica Neue", "sans-serif"],
        display: ["Space Grotesk", "sans-serif"],
      },
    },
  },
  plugins: [],
};

export default config;
