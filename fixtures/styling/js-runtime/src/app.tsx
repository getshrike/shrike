import { Inter } from "next/font/google";
import styles from "./theme.module.css";

const inter = Inter({ variable: "--font-inter", subsets: ["latin"] });
document.documentElement.classList.add("theme-reveal");
document.documentElement.style.setProperty("--reveal-y", "blue");
const read = getComputedStyle(document.documentElement).getPropertyValue("--js-read");
const missing = getComputedStyle(document.documentElement).getPropertyValue("--missing");

export const App = () => (
  <div className={styles.used} style={{ "--reveal-x": read, fontFamily: inter.style.fontFamily }}>
    {missing}
  </div>
);
