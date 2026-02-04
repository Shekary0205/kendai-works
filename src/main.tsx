import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";

// iOS Safari PWA detection and viewport fix
const isIOSPWA = () => {
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const isStandalone = (window.navigator as any).standalone === true;
  return isIOS && isStandalone;
};

if (isIOSPWA()) {
  document.documentElement.classList.add('ios-pwa');
  // Set CSS variable for actual viewport height
  const setViewportHeight = () => {
    const vh = window.innerHeight * 0.01;
    document.documentElement.style.setProperty('--vh', `${vh}px`);
  };
  setViewportHeight();
  window.addEventListener('resize', setViewportHeight);
}

createRoot(document.getElementById("root")!).render(<App />);
  