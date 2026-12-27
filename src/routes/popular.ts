import { Application, Request, Response } from "express";
import { SUPPORTED_TYPES } from "../CapeHandler";
import { MIN_PLAYERS, PopularCapes } from "../PopularCapes";

const DEFAULT_POPULAR_LIMIT = 100;
const MAX_POPULAR_LIMIT = 500;
const POPULAR_MAX_AGE_SECONDS = 30 * 60;

// query values can also be arrays or objects, e.g. ?limit[a]=1
function parseNumber(value: unknown): number {
    return typeof value === "string" ? parseInt(value) : NaN;
}

export const register = (app: Application) => {

    app.get("/popular/:type?", async function (req: Request, res: Response) {
        const type = (req.params["type"] || "all").toLowerCase();
        if (type !== "all" && !SUPPORTED_TYPES.includes(type)) {
            res.status(400).json({ error: type + " is not supported. (" + SUPPORTED_TYPES + ")" });
            return;
        }

        const popular = PopularCapes.get();
        if (!popular) {
            res.header("Cache-Control", "no-store");
            res.status(503).json({ error: "popular capes are not ready yet" });
            return;
        }

        const limit = Math.min(Math.max(parseNumber(req.query["limit"]) || DEFAULT_POPULAR_LIMIT, 1), MAX_POPULAR_LIMIT);
        const offset = Math.min(Math.max(parseNumber(req.query["offset"]) || 0, 0), Number.MAX_SAFE_INTEGER);

        const types: { [s: string]: number } = {};
        for (const cape of popular) {
            types[cape.type] = (types[cape.type] || 0) + 1;
        }
        const capes = type === "all" ? popular : popular.filter(cape => cape.type === type);

        res.header("Cache-Control", `public, max-age=${ POPULAR_MAX_AGE_SECONDS }`);
        res.json({
            type: type,
            minPlayers: MIN_PLAYERS,
            total: capes.length,
            limit: limit,
            offset: offset,
            types: types,
            capes: capes.slice(offset, offset + limit)
        });
    });

}
