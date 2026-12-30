import { createRequire } from "node:module";
import {
    UnauthorizedException,
    type ExecutionContext,
    type INestApplication,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import cookieParser from "cookie-parser";
import type { Request, Response } from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AuthGuard } from "../guards/auth.guard";
import { RolesGuard } from "../guards/roles.guard";
import { createCsrfMiddleware, generateCsrfToken } from "../middleware/csrf.middleware";
import { BlobController } from "./blob.controller";
import { NestBlobService } from "./blob.service";

describe("blob storage probe HTTP access", () => {
    let app: INestApplication;
    let base: string;
    const upload = vi.fn().mockResolvedValue({ ok: true });
    const probe = vi.fn().mockResolvedValue({ ok: true });

    async function csrfHeaders() {
        const csrf = await fetch(base + "/fixture/csrf");
        const { token } = (await csrf.json()) as { token: string };
        return {
            cookie: csrf.headers.getSetCookie()[0].split(";")[0],
            "x-csrf-token": token,
        };
    }

    beforeAll(async () => {
        // Vitest's TS transformer omits constructor parameter metadata.
        Reflect.defineMetadata("design:paramtypes", [NestBlobService], BlobController);
        const module = await Test.createTestingModule({
            controllers: [BlobController],
            providers: [
                {
                    provide: NestBlobService,
                    useValue: { blobHealthCheck: probe, uploadImage: upload },
                },
            ],
        })
            .overrideGuard(AuthGuard)
            .useValue({
                canActivate(context: ExecutionContext) {
                    const req = context.switchToHttp().getRequest<Request>();
                    const role = req.get("x-fixture-role");
                    if (!role) throw new UnauthorizedException();
                    req.user = { id: "1", role };
                    return true;
                },
            })
            .overrideGuard(RolesGuard)
            .useValue(new RolesGuard(new Reflector()))
            .compile();
        app = module.createNestApplication();
        app.setGlobalPrefix("api");
        app.use(cookieParser());
        app.use(createCsrfMiddleware());
        app.getHttpAdapter().get("/fixture/csrf", (req: Request, res: Response) => {
            res.json({ token: generateCsrfToken(req, res) });
        });
        await app.listen(0, "127.0.0.1");
        base = await app.getUrl();
    });

    afterAll(async () => {
        await app?.close();
    });

    it("passes a normal multipart file to the upload service", async () => {
        const data = new FormData();
        data.append("file", new Blob(["fixture"]), "fixture.txt");
        const result = await fetch(base + "/api/blob/upload", {
            method: "POST",
            headers: { ...(await csrfHeaders()), "x-fixture-role": "admin" },
            body: data,
        });
        expect(result.status).toBe(200);
        expect(upload).toHaveBeenCalledWith(
            expect.objectContaining({
                originalname: "fixture.txt",
                buffer: Buffer.from("fixture"),
            }),
        );
    });

    it("only lets an admin with CSRF protection run the write probe", async () => {
        const url = base + "/api/blob/health";
        expect((await fetch(url)).status).toBe(404);
        expect(
            (await fetch(url, { method: "POST", headers: { "x-fixture-role": "admin" } })).status,
        ).toBe(403);
        const headers = await csrfHeaders();
        expect((await fetch(url, { method: "POST", headers })).status).toBe(401);
        expect(
            (
                await fetch(url, {
                    method: "POST",
                    headers: { ...headers, "x-fixture-role": "customer" },
                })
            ).status,
        ).toBe(403);
        expect(probe).not.toHaveBeenCalled();
        const response = await fetch(url, {
            method: "POST",
            headers: { ...headers, "x-fixture-role": "admin" },
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true });
        expect(probe).toHaveBeenCalledTimes(1);
    });
});

it("loads the application's patched multipart parser in Nest upload interceptors", () => {
    const fromApp = createRequire(__filename);
    const fromNest = createRequire(fromApp.resolve("@nestjs/platform-express"));
    expect(fromNest.resolve("multer")).toBe(fromApp.resolve("multer"));
});
