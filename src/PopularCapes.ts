import * as Sentry from "@sentry/node";
import { BLOCKED_POPULAR_IMAGES } from "./BlockedPopularImages";
import { CapeHandler } from "./CapeHandler";
import { Cape } from "./database/schemas/cape";
import { CapeType } from "./typings/CapeType";
import { ICape } from "./typings/ICapeDocument";
import { PopularCape } from "./typings/PopularCape";
import { HAS_NO_CAPE, Maybe } from "./util";

export const MIN_PLAYERS = 200;

const REFRESH_INTERVAL = 6 * 60 * 60 * 1000;

// images providers serve to players who don't have a cape
const PLACEHOLDER_IMAGES = [
    // labymod
    "d4b498a2be1e8b16973e63455861171f6d3d8db08fa2b047dab18def51ad1afbee16403778105aea336a9db66b7ef26ada7476eadaf11db945217d2949fb0c86"
];

/**
 * Capes that at least MIN_PLAYERS different players have been recorded with, now or in the past
 */
export class PopularCapes {

    private static capes: Maybe<PopularCape[]>;
    private static refreshing = false;
    // images that expired during a refresh, which may have looked them up before that
    private static expiredWhileRefreshing = new Set<string>();

    static start(): void {
        setInterval(() => this.refresh(), REFRESH_INTERVAL);
        this.refresh();
    }

    /**
     * Sorted by number of players, undefined until the first refresh is done
     */
    static get(): Maybe<PopularCape[]> {
        return this.capes;
    }

    /**
     * Removes an image that was deleted, so it isn't listed until the next refresh
     */
    static removeImage(imageHash: string): void {
        if (this.refreshing) {
            this.expiredWhileRefreshing.add(imageHash);
        }
        this.capes = this.capes?.filter(cape => cape.imageHash !== imageHash);
    }

    private static async refresh(): Promise<void> {
        if (this.refreshing) return;
        this.refreshing = true;
        try {
            // Waits for the index the queries need, does nothing if it already exists.
            // Not Cape.init(), which keeps failing until a restart if the first build failed
            await Cape.createIndexes();
            const start = Date.now();
            const capes = await this.query();
            this.capes = capes.filter(cape => !this.expiredWhileRefreshing.has(cape.imageHash));
            console.log(`popular capes query found ${ this.capes.length } capes, took ${ (Date.now() - start) / 1000 }s`);
        } catch (e) {
            console.warn(e);
            Sentry.captureException(e);
        } finally {
            this.refreshing = false;
            this.expiredWhileRefreshing.clear();
        }
    }

    private static async query(): Promise<PopularCape[]> {
        // A player can have many records of the same image, so this only narrows down which images to count players for
        const candidates: { _id: { type: CapeType, imageHash: string } }[] = await Cape.aggregate([
            {$match: {type: {$in: Object.values(CapeType)}, imageHash: {$lt: HAS_NO_CAPE, $nin: [...PLACEHOLDER_IMAGES, ...BLOCKED_POPULAR_IMAGES]}}},
            {$group: {_id: {type: "$type", imageHash: "$imageHash"}, records: {$sum: 1}}},
            {$match: {records: {$gte: MIN_PLAYERS}}},
            {$project: {_id: 1}}
        ])
            // mongo can otherwise pick an index without all the fields and read every document
            .hint({type: 1, imageHash: 1, player: 1})
            .allowDiskUse(true).exec();

        const capes: PopularCape[] = [];
        // one at a time to keep the load on the database low
        for (const {_id: image} of candidates) {
            const cape = await Cape.findOne({...image, imageExpired: {$ne: true}}).lean<ICape>().exec();
            if (!cape) continue; // the image isn't stored anymore
            const [result] = await Cape.aggregate<{ players: number }>([
                {$match: image},
                {$group: {_id: "$player"}},
                {$count: "players"}
            ]).allowDiskUse(true).exec();
            if (!result || result.players < MIN_PLAYERS) continue;
            capes.push(await CapeHandler.makePopularCape(cape, result.players));
        }
        // type and image as tie-breakers, so capes with the same number of players don't move between pages on a refresh
        return capes.sort((a, b) => b.players - a.players || a.type.localeCompare(b.type) || a.imageHash.localeCompare(b.imageHash));
    }

}
