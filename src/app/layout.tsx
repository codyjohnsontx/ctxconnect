import type { Metadata } from "next";
import { Inter } from "next/font/google";
import { MotionProvider } from "@/components/motion-provider";
import "./globals.css";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Attend",
  description: "Internal dealership communication command center",
  manifest: "/manifest.webmanifest",
  appleWebApp: {
    capable: true,
    title: "Attend",
    statusBarStyle: "default",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${inter.variable} h-full antialiased`}
    >
      <head>
        {/* Before first paint, so a dark browser never flashes light. Nothing
            stored is light: the product starts light by decision, and the
            system's preference is not consulted - the control at the top of
            the login page, and Appearance on Settings, are the only ways to
            dark. The key is a retained identifier (tests/product-name.test.ts). */}
        <script
          dangerouslySetInnerHTML={{
            __html: `try{document.documentElement.classList.toggle("dark",localStorage.getItem("ctx-theme")==="dark")}catch{}`,
          }}
        />
      </head>
      <body className="flex min-h-full flex-col">
        <MotionProvider>{children}</MotionProvider>
      </body>
    </html>
  );
}
