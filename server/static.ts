import express from 'express';
import type { Express } from 'express';
import fs from "node:fs";
import path from "node:path";

export function serveStatic(app: Express) {
  const distPath = path.resolve(__dirname, "public");
  if (!fs.existsSync(distPath)) {
    throw new Error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`,
    );
  }

  const assetsDir = path.resolve(distPath, "assets");
  app.use(
    "/assets",
    express.static(assetsDir, {
      immutable: true,
      maxAge: "365d",
      setHeaders: (res) => {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      },
    }),
  );

  app.use(
    express.static(distPath, {
      index: false,
      setHeaders: (res, filePath) => {
        if (filePath.endsWith(".html")) {
          res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
          res.setHeader("Pragma", "no-cache");
          res.setHeader("Expires", "0");
        }
      },
    }),
  );

  // Never serve index.html for missing JS/CSS/asset files (prevents MIME type text/html crashes)
  app.use("/{*path}", (req, res) => {
    const p = req.path || "";
    if (
      p.startsWith("/assets/") ||
      p.startsWith("/api/") ||
      /\.(js|mjs|css|map|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|json)$/i.test(p)
    ) {
      res.status(404).type("text/plain").send("Asset not found");
      return;
    }
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.sendFile(path.resolve(distPath, "index.html"));
  });
}
