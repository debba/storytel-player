import Fastify, { FastifyRequest, FastifyReply } from "fastify";
import StorytelClient from "./storytelApi";
import crypto from "crypto";
import dotenv from "dotenv";
import fastifyJWT from "@fastify/jwt";
import fastifyCors from "@fastify/cors";
import fs from "fs";
import path from "path";
import { pathToFileURL } from "url";
import axios from "axios";
import { appLogger } from "./logger";
import { encryptPassword } from "./passwordCrypt";

// Extend JWT user type. Legacy (email/password) login populates storytelToken,
// jwt, and encryptedPassword; SSO login populates the sso* fields instead and
// leaves the legacy ones empty. Email is set in both cases.
interface JWTUser {
  email: string;
  storytelToken: string;
  jwt: string;
  encryptedPassword?: string;
  ssoStorytelSession?: string;
  ssoFirebaseRefreshToken?: string;
  ssoFirebaseApiKey?: string;
  ssoCid?: string;
}

function hydrateStorytelClient(user: JWTUser): StorytelClient {
  const client = new StorytelClient();
  if (
    user.ssoStorytelSession &&
    user.ssoFirebaseRefreshToken &&
    user.ssoFirebaseApiKey
  ) {
    client.loginViaSso({
      storytelSession: user.ssoStorytelSession,
      firebaseRefreshToken: user.ssoFirebaseRefreshToken,
      firebaseApiKey: user.ssoFirebaseApiKey,
      email: user.email,
      cid: user.ssoCid ?? "",
    });
  } else {
    client.loginData = {
      accountInfo: {
        singleSignToken: user.storytelToken ?? "",
        jwt: user.jwt ?? "",
      },
    };
    if (user.email && user.encryptedPassword) {
      client.setCredentials(user.email, user.encryptedPassword);
    }
  }
  return client;
}

// Extend FastifyRequest with user property
declare module "@fastify/jwt" {
  interface FastifyJWT {
    user: JWTUser;
  }
}

// Extend Fastify instance with authenticate decorator
declare module "fastify" {
  interface FastifyInstance {
    authenticate: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<void>;
  }
}

dotenv.config({
  quiet: true,
});

// Sends 401 when the Storytel session expired, or appropriate status code for other errors.
function replyError(reply: FastifyReply, error: any) {
  if (error.isStorytelUnauthorized) {
    return reply.code(401).send({ error: error.message });
  }
  const statusCode =
    error.status ||
    error.statusCode ||
    (error.response && error.response.status) ||
    500;
  return reply.code(statusCode).send({ error: error.message });
}

const JWT_SECRET =
  process.env.JWT_SECRET ||
  "your-super-secret-jwt-key-change-this-in-production";
const DOWNLOADS_DIR = process.env.IS_ELECTRON
  ? "" + process.env.DOWNLOAD_PATH
  : path.join(__dirname, "downloads");

// Ensure downloads directory exists
if (!fs.existsSync(DOWNLOADS_DIR)) {
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
}

// Downloaded files are named "<title> [<bookId>].mp3" so they are recognizable
// in a file manager. The bookId suffix stays the lookup key, because most
// routes only know the bookId. Older downloads are named "<bookId>.mp3" and
// are still found by findDownloadedFile.
const MAX_TITLE_LENGTH = 120;

function isValidBookId(bookId: unknown): bookId is string {
  return typeof bookId === "string" && /^\d+$/.test(bookId);
}

function sanitizeFileTitle(title: string): string {
  return title
    .replace(/[<>:"/\\|?*#%\x00-\x1f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TITLE_LENGTH)
    .replace(/[. ]+$/, ""); // Windows rejects trailing dots and spaces
}

function buildDownloadPath(bookId: string, title?: string): string {
  const safeTitle = title ? sanitizeFileTitle(title) : "";
  const fileName = safeTitle
    ? `${safeTitle} [${bookId}].mp3`
    : `${bookId}.mp3`;
  return path.join(DOWNLOADS_DIR, fileName);
}

function findDownloadedFile(bookId: string): string | null {
  if (!isValidBookId(bookId)) return null;

  const legacyPath = path.join(DOWNLOADS_DIR, `${bookId}.mp3`);
  if (fs.existsSync(legacyPath)) return legacyPath;

  const suffix = ` [${bookId}].mp3`;
  const match = fs
    .readdirSync(DOWNLOADS_DIR)
    .find((name) => name.endsWith(suffix));
  return match ? path.join(DOWNLOADS_DIR, match) : null;
}

const activeDownloads = new Map<
  string,
  {
    controller: AbortController;
    writer: fs.WriteStream;
    filePath: string;
  }
>();

const fastify = Fastify({ logger: process.env.NODE_ENV !== "production" });

// Register plugins
fastify.register(fastifyCors, {
  origin: "http://localhost:3000",
  credentials: true,
  methods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
});

fastify.register(fastifyJWT, {
  secret: JWT_SECRET,
});
// Authentication decorator
fastify.decorate(
  "authenticate",
  async function (request: FastifyRequest, reply: FastifyReply) {
    try {
      await request.jwtVerify();
    } catch (err) {
      reply.code(401).send({ error: "Not authenticated" });
    }
  },
);

// Route per login
fastify.post<{
  Body: { email: string; password: string };
}>("/api/login", async (request, reply) => {
  try {
    const { email, password } = request.body;

    if (!email || !password) {
      return reply.code(400).send({ error: "Email and password required" });
    }

    const storytelClient = new StorytelClient();
    const loginData = await storytelClient.login(email, password);
    const encPwd = encryptPassword(password.trim());

    // Create JWT token with storytel client data
    const token = fastify.jwt.sign({
      storytelToken: loginData.accountInfo.singleSignToken,
      jwt: loginData.accountInfo.jwt,
      email: email,
      encryptedPassword: encPwd,
    });

    reply.send({ success: true, message: "Login successful", token });
  } catch (error: any) {
    replyError(reply, error);
  }
});

// Route per SSO login (Google / Apple via Storytel web flow). The Electron
// SsoManager captures the storytel_session cookie and the Firebase refresh
// token from the in-app webview after the user completes Storytel's web
// login, then POSTs them here so we mint our own JWT just like /api/login.
fastify.post<{
  Body: {
    storytelSession: string;
    firebaseRefreshToken: string;
    firebaseApiKey: string;
    email?: string;
    cid?: string;
  };
}>("/api/sso-login", async (request, reply) => {
  try {
    const {
      storytelSession,
      firebaseRefreshToken,
      firebaseApiKey,
      email,
      cid,
    } = request.body;

    if (!storytelSession || !firebaseRefreshToken || !firebaseApiKey) {
      return reply.code(400).send({ error: "Missing SSO credentials" });
    }

    const token = fastify.jwt.sign({
      email: email ?? "",
      storytelToken: "",
      jwt: "",
      ssoStorytelSession: storytelSession,
      ssoFirebaseRefreshToken: firebaseRefreshToken,
      ssoFirebaseApiKey: firebaseApiKey,
      ssoCid: cid ?? "",
    });

    reply.send({ success: true, message: "SSO login successful", token });
  } catch (error: any) {
    reply.code(401).send({ error: error.message });
  }
});

// Route per logout
fastify.post("/api/logout", async (_request, reply) => {
  reply.send({ success: true, message: "Logged out successfully" });
});

// Route per ottenere bookshelf
fastify.get(
  "/api/bookshelf",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const storytelClient = hydrateStorytelClient(request.user);

      const bookshelf = await storytelClient.getBookshelf();
      reply.send(bookshelf);
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

// Route to search Storytel catalog
fastify.get<{
  Querystring: { q?: string; query?: string };
}>(
  "/api/search",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const q = request.query.q || request.query.query || "";
      if (!q.trim()) {
        return reply.send({ results: [] });
      }

      const storytelClient = hydrateStorytelClient(request.user);
      const results = await storytelClient.searchCatalog(q);
      reply.send({ results });
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

// Route to add book to bookshelf
fastify.post<{
  Body: { consumableId: string };
}>(
  "/api/bookshelf/add",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { consumableId } = request.body;
      if (!consumableId) {
        return reply.code(400).send({ error: "Missing consumableId" });
      }

      const storytelClient = hydrateStorytelClient(request.user);
      const result = await storytelClient.addToBookshelf(consumableId);

      // The Storytel endpoint answers 200 even when it ignores the write, so
      // only report success once the book was seen on the bookshelf.
      if (!result.added) {
        return reply.code(502).send({
          code: "ADD_TO_BOOKSHELF_NOT_CONFIRMED",
          error: "Storytel accepted the request but the book is not on the bookshelf",
        });
      }

      reply.send({ success: true, result });
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

// Route to remove a book from the bookshelf
fastify.post<{
  Body: { consumableId: string };
}>(
  "/api/bookshelf/remove",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { consumableId } = request.body;
      if (!consumableId) {
        return reply.code(400).send({ error: "Missing consumableId" });
      }

      const storytelClient = hydrateStorytelClient(request.user);
      const result = await storytelClient.removeFromBookshelf(consumableId);

      // Same contract as /bookshelf/add: Storytel answers 200 even when it
      // ignores the write, so only report success once the book is really gone.
      if (!result.removed) {
        return reply.code(502).send({
          code: "REMOVE_FROM_BOOKSHELF_NOT_CONFIRMED",
          error:
            "Storytel accepted the request but the book is still on the bookshelf",
        });
      }

      reply.send({ success: true, result });
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

// Route per ottenere stream URL
fastify.post<{
  Body: { bookId: string; consumableId?: string };
}>(
  "/api/stream",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { bookId, consumableId } = request.body;
      const localFilePath = findDownloadedFile(bookId);

      // Check if file exists locally
      if (localFilePath) {
        // Use custom protocol for Electron, fallback to HTTP for browser
        const isElectron =
          request.headers["user-agent"]?.includes("Electron") ||
          process.env.IS_ELECTRON === "true";

        if (isElectron) {
          // Use file:// protocol directly for Electron
          console.log(localFilePath);
          reply.send({
            // pathToFileURL escapes spaces and other characters in titles
            streamUrl: pathToFileURL(localFilePath).href,
            remote: false,
          });
        } else {
          // Use HTTP endpoint for browser
          const protocol = request.protocol;
          const host = request.hostname;
          const port = (request.socket as any).localPort || 3001;
          const baseUrl = `${protocol}://${host}:${port}`;

          reply.send({
            streamUrl: `${baseUrl}/api/local-stream/${bookId}`,
            remote: false,
          });
        }
      } else {
        const storytelClient = hydrateStorytelClient(request.user);
        // Prefer the new api.storytel.net assets endpoint (needs consumableId);
        // fall back to the legacy programId-based stream if not provided.
        const streamUrl = consumableId
          ? await storytelClient.getAudioStreamUrl(consumableId)
          : await storytelClient.getStreamUrl(bookId);
        reply.send({ streamUrl, remote: true });
      }
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

// Route per salvare bookmark
fastify.post<{
  Params: { consumableId: string };
  Body: { position: number; note: string };
}>(
  "/api/bookmarks/:consumableId",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { consumableId } = request.params;
      const { position, note } = request.body;

      const storytelClient = hydrateStorytelClient(request.user);

      await storytelClient.setBookmark(consumableId, position, note);

      reply.send({ success: true, message: "Bookmark saved" });
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

fastify.delete<{
  Params: { consumableId: string; bookmarkId: string };
}>(
  "/api/bookmarks/:consumableId/:bookmarkId",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { consumableId, bookmarkId } = request.params;
      const storytelClient = hydrateStorytelClient(request.user);

      await storytelClient.deleteBookmark(consumableId, bookmarkId);

      reply.send({ success: true, message: "Bookmark removed" });
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

fastify.put<{
  Params: { consumableId: string; bookmarkId: string };
  Body: any;
}>(
  "/api/bookmarks/:consumableId/:bookmarkId",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { consumableId, bookmarkId } = request.params;
      const storytelClient = hydrateStorytelClient(request.user);

      await storytelClient.updateBookmark(
        consumableId,
        bookmarkId,
        request.body,
      );

      reply.send({ success: true, message: "Bookmark removed" });
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

fastify.get(
  "/api/bookmark-positional",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const storytelClient = hydrateStorytelClient(request.user);

      const bookmarks = await storytelClient.getBookmarkPositional();
      reply.send(bookmarks);
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

fastify.get<{
  Params: { consumableId: string };
}>(
  "/api/bookmark-positional/:consumableId",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { consumableId } = request.params;

      const storytelClient = hydrateStorytelClient(request.user);

      const bookmarks =
        await storytelClient.getBookmarkPositional(consumableId);
      reply.send(bookmarks);
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

fastify.put<{
  Params: { consumableId: string };
  Body: { position: number };
}>(
  "/api/bookmark-positional/:consumableId",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { consumableId } = request.params;
      const { position } = request.body;

      const storytelClient = hydrateStorytelClient(request.user);

      const deviceId =
        process.env.DEVICE_ID || crypto.randomUUID().toUpperCase();
      const updated = await storytelClient.updateBookmarkPositional(
        consumableId,
        position,
        deviceId,
      );
      reply.send(updated);
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

fastify.get<{
  Params: { consumableId: string };
}>(
  "/api/bookmarks/:consumableId",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { consumableId } = request.params;
      const storytelClient = hydrateStorytelClient(request.user);

      const bookmarks = await storytelClient.getBookmark(consumableId);
      reply.send(bookmarks);
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

fastify.get<{
  Params: { consumableId: string };
}>(
  "/api/bookmetadata/:consumableId",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { consumableId } = request.params;
      const storytelClient = hydrateStorytelClient(request.user);
      const bookInfoContent =
        await storytelClient.getPlayBookMetaData(consumableId);
      reply.send(bookInfoContent);
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);



fastify.get<{
  Params: { consumableId: string };
}>(
  "/api/book-details/:consumableId",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { consumableId } = request.params;
      const storytelClient = hydrateStorytelClient(request.user);
      const details = await storytelClient.getBookDetails(consumableId);
      reply.send(details);
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

// Route per controllare stato autenticazione
fastify.get("/api/auth/status", async (request, reply) => {
  try {
    await request.jwtVerify();
    reply.send({ authenticated: true });
  } catch (err) {
    reply.send({ authenticated: false });
  }
});

// Route per ottenere informazioni account
fastify.get(
  "/api/account",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      reply.send({ email: request.user.email });
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

// Locale loaders keyed by language code. The import paths are written out
// literally so esbuild can bundle every locale into the server build - a
// computed `import("./locales/" + code)` is not resolvable at build time.
//
// Adding a language? Add the JSON file here and mirror it in
// `client/src/config/languages.ts` and `src/i18n/languages.ts`.
const LOCALE_LOADERS = {
  de: () => import("./locales/de.json"),
  en: () => import("./locales/en.json"),
  es: () => import("./locales/es.json"),
  fr: () => import("./locales/fr.json"),
  it: () => import("./locales/it.json"),
  pl: () => import("./locales/pl.json"),
  fi: () => import("./locales/fi.json"),
  sv: () => import("./locales/sv.json"),
  tr: () => import("./locales/tr.json"),
} as const;

type SupportedLanguage = keyof typeof LOCALE_LOADERS;

const SUPPORTED_LANGUAGES = Object.keys(LOCALE_LOADERS) as SupportedLanguage[];

const loadLocale = async (code: SupportedLanguage) =>
  (await LOCALE_LOADERS[code]()).default;

fastify.get<{
  Querystring: { lang?: string };
}>("/api/translations", async (request, reply) => {
  try {
    const { lang } = request.query;

    // Accept region variants and odd casing ("sv-FI", "SV", "sv_FI" -> "sv").
    // Without this a locale like sv-FI fell through to the "every language"
    // branch below, which i18next then loaded as a single unusable bundle.
    const requested = (lang ?? "").trim().toLowerCase().replace(/_/g, "-");
    const base = requested.split("-")[0];
    const match = SUPPORTED_LANGUAGES.find(
      (code) => code === requested || code === base,
    );

    if (match) {
      const translations = await loadLocale(match);
      reply.header("Content-Language", match);
      reply.send(translations);
    } else {
      // No usable `lang`: hand back every bundle, keyed by language code.
      const bundles = await Promise.all(
        SUPPORTED_LANGUAGES.map(async (code) => [code, await loadLocale(code)] as const),
      );
      reply.send(Object.fromEntries(bundles));
    }
  } catch (error: any) {
    reply.code(500).send({ error: "Failed to load translations" });
  }
});

// Route per scaricare il file audio da remoto
fastify.post<{
  Body: {
    bookId: string;
    consumableId?: string;
    book?: { book?: { name?: string } };
  };
}>(
  "/api/download",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { bookId, consumableId, book } = request.body;

      if (!isValidBookId(bookId)) {
        return reply.code(400).send({ error: "Invalid bookId" });
      }

      // Check if already exists
      if (findDownloadedFile(bookId)) {
        return reply.send({
          success: true,
          message: "File already downloaded",
          percentage: 100,
        });
      }

      if (activeDownloads.has(bookId)) {
        return reply.code(409).send({ error: "Download already in progress" });
      }

      // Get stream URL
      const storytelClient = hydrateStorytelClient(request.user);
      // Prefer the new api.storytel.net assets endpoint (needs consumableId);
      // fall back to the legacy programId-based stream if not provided.
      const streamUrl = consumableId
        ? await storytelClient.getAudioStreamUrl(consumableId)
        : await storytelClient.getStreamUrl(bookId);

      // Download to a temporary file and rename it on completion, so a
      // partial download is never picked up by findDownloadedFile.
      const localFilePath = buildDownloadPath(bookId, book?.book?.name);
      const partFilePath = `${localFilePath}.part`;

      // Create AbortController for this download
      const controller = new AbortController();
      const writer = fs.createWriteStream(partFilePath);

      // Track this download
      activeDownloads.set(bookId, {
        controller,
        writer,
        filePath: partFilePath,
      });

      try {
        // Download the file
        const response = await axios({
          method: "GET",
          url: streamUrl,
          responseType: "stream",
          signal: controller.signal as any,
        });

        const totalLength = parseInt(
          response.headers["content-length"] || "0",
          10,
        );
        let downloadedLength = 0;

        response.data.on("data", (chunk: Buffer) => {
          downloadedLength += chunk.length;
          const percentage =
            totalLength > 0
              ? Math.round((downloadedLength / totalLength) * 100)
              : 0;

          if (percentage % 10 === 0) {
            fastify.log.info(`Download progress for ${bookId}: ${percentage}%`);
          }
        });

        response.data.pipe(writer);

        await new Promise<void>((resolve, reject) => {
          // Wait for "close" rather than "finish" so the file handle is
          // released before the rename below
          writer.on("close", () => resolve());
          writer.on("error", reject);
          // pipe() does not forward source errors, so a dropped connection
          // would otherwise leave this promise pending forever
          response.data.on("error", reject);
          controller.signal.addEventListener("abort", () => {
            reject(new Error("Download cancelled"));
          });
        });

        // A connection that ends early can still finish the writer cleanly;
        // never promote a truncated file to a finished download
        if (totalLength > 0 && downloadedLength < totalLength) {
          throw new Error(
            `Download incomplete: received ${downloadedLength} of ${totalLength} bytes`,
          );
        }

        fs.renameSync(partFilePath, localFilePath);

        // Clean up
        activeDownloads.delete(bookId);

        reply.send({
          success: true,
          message: "Download completed",
          percentage: 100,
        });
      } catch (error: any) {
        // Clean up on error
        activeDownloads.delete(bookId);

        // Remove partial file (close it first: Windows cannot delete an open file)
        await new Promise<void>((resolve) => {
          if (writer.closed) return resolve();
          writer.once("close", () => resolve());
          writer.destroy();
        });
        try {
          if (fs.existsSync(partFilePath)) {
            fs.unlinkSync(partFilePath);
          }
        } catch (err) {
          // Not fatal: a .part file is never played and is replaced next time
          console.error("Could not delete partial file:", err);
        }

        if (error.message === "Download cancelled") {
          reply.code(499).send({ error: "Download cancelled" });
        } else {
          throw error;
        }
      }
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

// Route per cancellare download in corso
fastify.delete<{
  Params: { bookId: string };
}>(
  "/api/download/:bookId",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { bookId } = request.params;

      const download = activeDownloads.get(bookId);
      if (!download) {
        return reply.send({ error: "No active download found" });
      }

      // Abort the download
      download.controller.abort();

      // Close the writer stream
      download.writer.end();
      download.writer.destroy();

      // Wait a bit for the writer to close
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Remove partial file
      try {
        if (fs.existsSync(download.filePath)) {
          fs.unlinkSync(download.filePath);
        }
      } catch (err) {
        // File might be locked, ignore
        console.error("Could not delete partial file:", err);
      }

      // Clean up
      activeDownloads.delete(bookId);

      reply.send({ success: true, message: "Download cancelled" });
    } catch (error: any) {
      console.error("Error cancelling download:", error);
      replyError(reply, error);
    }
  },
);

fastify.get<{ Params: { bookId: string } }>(
  "/api/local-stream/:bookId",
  async (request, reply) => {
    try {
      const { bookId } = request.params;
      const filePath = findDownloadedFile(bookId);

      if (!filePath) {
        return reply.code(404).send({ error: "File not found" });
      }

      const stat = fs.statSync(filePath);
      const range = request.headers.range;

      if (range) {
        const [startStr, endStr] = range.replace(/bytes=/, "").split("-");
        const start = parseInt(startStr, 10);
        const end = endStr ? parseInt(endStr, 10) : stat.size - 1;

        if (start >= stat.size || end >= stat.size) {
          reply
            .code(416)
            .header("Content-Range", `bytes */${stat.size}`)
            .send();
          return;
        }

        const chunkSize = end - start + 1;
        const fileStream = fs.createReadStream(filePath, { start, end });

        reply
          .code(206) // partial content
          .header("Content-Range", `bytes ${start}-${end}/${stat.size}`)
          .header("Accept-Ranges", "bytes")
          .header("Content-Length", chunkSize)
          .header("Content-Type", "audio/mpeg")
          .send(fileStream);
        return reply;
      } else {
        const fileStream = fs.createReadStream(filePath);
        reply
          .header("Content-Length", stat.size)
          .header("Content-Type", "audio/mpeg")
          .header("Accept-Ranges", "bytes")
          .send(fileStream);
        return reply;
      }
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

fastify.get<{
  Params: { bookId: string };
}>(
  "/api/download/:bookId",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { bookId } = request.params;
      const localFilePath = findDownloadedFile(bookId);

      if (!localFilePath) {
        return reply.code(404).send({ error: "File not found" });
      }

      const stream = fs.createReadStream(localFilePath);
      reply.type("audio/mpeg").send(stream);
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

// Route per verificare lo stato del download
fastify.get<{
  Params: { bookId: string };
}>(
  "/api/download-status/:bookId",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { bookId } = request.params;
      reply.send({ downloaded: findDownloadedFile(bookId) !== null });
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

// Route per eliminare file scaricato
fastify.delete<{
  Params: { bookId: string };
}>(
  "/api/downloaded-file/:bookId",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    try {
      const { bookId } = request.params;
      const localFilePath = findDownloadedFile(bookId);

      if (!localFilePath) {
        return reply.code(404).send({ error: "File not found" });
      }

      // Delete the file
      fs.unlinkSync(localFilePath);

      reply.send({ success: true, message: "File deleted successfully" });
    } catch (error: any) {
      replyError(reply, error);
    }
  },
);

fastify.get(
  "/api/logs",
  {
    preHandler: fastify.authenticate,
  },
  async (_request, reply) => {
    reply.send(appLogger.getLogs());
  },
);

fastify.delete(
  "/api/logs",
  {
    preHandler: fastify.authenticate,
  },
  async (_request, reply) => {
    appLogger.clearLogs();
    reply.send({ success: true });
  },
);

fastify.post<{ Body: { message: string; data?: any } }>(
  "/api/logs/action",
  {
    preHandler: fastify.authenticate,
  },
  async (request, reply) => {
    appLogger.add({
      type: "action",
      message: request.body.message,
      data: request.body.data,
    });
    reply.send({ success: true });
  },
);

fastify.get(
  "/api/logs/export",
  {
    preHandler: fastify.authenticate,
  },
  async (_request, reply) => {
    const logs = appLogger.getLogs();
    reply.header(
      "Content-Disposition",
      'attachment; filename="storytel-logs.json"',
    );
    reply.header("Content-Type", "application/json");
    reply.send(JSON.stringify(logs, null, 2));
  },
);

export default fastify;
