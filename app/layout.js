import "./globals.css";

export const metadata = {
  title: "Focus Timer",
  description: "Task queue with timers, reminders and focus tracking",
};

// Runs before first paint so a saved dark theme doesn't flash light.
const themeScript = `try{if(localStorage.getItem("focus-timer-theme")==="dark")document.documentElement.dataset.theme="dark"}catch{}`;

export default function RootLayout({ children }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
