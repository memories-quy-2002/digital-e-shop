import fs from "node:fs";
import path from "node:path";
import { env } from "#src/config/env.config";
import { PrismaClient } from "#src/generated/prisma/client";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { requireDatabaseUrl } from "./require-database-url";

declare global {
    var __prisma: PrismaClient | undefined;
}

// Prisma 7 no longer reads the connection URL from schema.prisma; the runtime
// client connects through a driver adapter. PrismaMariaDb speaks the MySQL
// protocol, so it serves this MySQL database.
const databaseUrl = new URL(requireDatabaseUrl());
const caPath = env.dbSslCaPath || path.resolve(__dirname, "..", "ca.pem");
const ssl = env.dbSsl
    ? {
          ca: fs.readFileSync(caPath, "utf8"),
          rejectUnauthorized: true,
          ...(env.dbHost.endsWith(".proxy.rlwy.net")
              ? { checkServerIdentity: (): null => null }
              : {}),
      }
    : undefined;

const adapter = new PrismaMariaDb({
    host: env.dbHost || databaseUrl.hostname,
    port: env.dbPort || Number(databaseUrl.port || 3306),
    user: env.dbUser || decodeURIComponent(databaseUrl.username),
    password: env.dbPassword || decodeURIComponent(databaseUrl.password),
    database: env.dbName || decodeURIComponent(databaseUrl.pathname.slice(1)),
    ssl,
    timezone: "Z",
});

const prisma: PrismaClient =
    global.__prisma ??
    new PrismaClient({
        adapter,
        log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
    });

if (process.env.NODE_ENV !== "production") {
    global.__prisma = prisma;
}

export = prisma;
