import * as Sentry from "@sentry/node";
import { Cape } from "./database/schemas/cape";
import { Caching } from "./Caching";
import { RETIRED_TYPES } from "./CapeHandler";
import { ImageGuard } from "./ImageGuard";
import { PopularCapes } from "./PopularCapes";
import { Requests } from "./Requests";
import { getConfig } from "./typings/Configs";
import { CapeType } from "./typings/CapeType";
import { HAS_NO_CAPE } from "./util";
import { info, warn } from "./util/colors";
import { captureUpstreamError } from "./util/sentry";

const config = getConfig();

const DAY_SECONDS = 24 * 60 * 60;
const RUN_INTERVAL_MILLIS = DAY_SECONDS * 1000;

// Cutoffs to compare in the logs while deleting is turned off
const DRY_RUN_DAYS = [30, 90, 180];

// 20 images (up to 40 requests) every 250ms stays below the limit of 200 requests per second and batch token
const BATCH_SIZE = 20;
const BATCH_INTERVAL_MILLIS = 250;

const DELETE_RETRY_MILLIS = 1000;

const BATCH_TOKEN_MIN_REMAINING_MILLIS = 60 * 1000;

type Days = Partial<Record<CapeType, number>>;
type Cutoffs = { type: CapeType, time: number }[];
type ExpiredImage = { _id: string, animated: boolean | null };

/**
 * Deletes cape images from Cloudflare that haven't been loaded for a while.
 * The cape documents are kept and marked with imageExpired, so the image is uploaded again the next time the cape is loaded.
 */
export class ImageExpiry {

    private static batchToken?: { token: string, expiresAt: number };

    static start(): void {
        if (Object.keys(config.imageExpiry.days).length <= 0) {
            return;
        }
        const run = () => this.run().catch(e => {
            // don't log the error itself, request errors contain the api token
            const request = e.config ? ` (${ e.config.method } ${ e.config.url })` : "";
            console.warn(warn(`Image expiry failed: ${ e.message }${ request }`));
            Sentry.captureException(e);
        });
        setInterval(run, RUN_INTERVAL_MILLIS);
        run();
    }

    static async run(): Promise<void> {
        const {days, deleteLimit} = config.imageExpiry;
        if (deleteLimit > 0) {
            console.log(info(`Image expiry: looking for up to ${ deleteLimit } images to delete with ${ JSON.stringify(days) }`));
            await this.deleteExpired(this.cutoffs(days), deleteLimit);
        } else {
            console.log(info(`Image expiry dry run: counting images with ${ JSON.stringify(days) }, results are logged when the count is done`));
            await this.logExpired(days);
        }
    }

    private static cutoffs(days: Days): Cutoffs {
        const now = Math.floor(Date.now() / 1000); // cape times are in seconds
        return Object.entries(days)
            .filter(([type]) => !RETIRED_TYPES.includes(type as CapeType)) // their images can't be loaded again
            .map(([type, typeDays]) => ({type: type as CapeType, time: now - typeDays! * DAY_SECONDS}));
    }

    /**
     * Accumulator that is true if any cape using the image still needs it.
     * Images are shared between players and types, so a single recently loaded cape or a type without expiry keeps the image.
     */
    private static inUse(cutoffs: Cutoffs) {
        return {
            $max: {
                $not: [{
                    $or: cutoffs.map(cutoff => ({
                        $and: [
                            {$eq: ["$type", cutoff.type]},
                            {$isNumber: "$time"},
                            {$lt: ["$time", cutoff.time]}
                        ]
                    }))
                }]
            }
        };
    }

    private static groupByImage(accumulators: Record<string, any>): any[] {
        return [
            {$match: {imageHash: {$type: "string", $ne: HAS_NO_CAPE}}},
            {
                $group: {
                    _id: "$imageHash",
                    alreadyExpired: {$min: {$ifNull: ["$imageExpired", false]}},
                    ...accumulators
                }
            },
            {$match: {alreadyExpired: false}}
        ];
    }

    private static async logExpired(days: Days): Promise<void> {
        const types = Object.keys(days) as CapeType[];
        const inUse: Record<string, any> = {configured: this.inUse(this.cutoffs(days))};
        for (const dryRunDays of DRY_RUN_DAYS) {
            const sameDays: Days = {};
            types.forEach(type => sameDays[type] = dryRunDays);
            inUse[`days${ dryRunDays }`] = this.inUse(this.cutoffs(sameDays));
        }
        const counts: Record<string, any> = {};
        for (const key of Object.keys(inUse)) {
            counts[key] = {$sum: {$cond: [`$${ key }`, 0, 1]}};
        }

        const [result] = await Cape.aggregate([
            ...this.groupByImage(inUse),
            {$group: {_id: null, total: {$sum: 1}, ...counts}}
        ]).allowDiskUse(true).exec();
        if (!result) {
            console.log(info("Image expiry dry run: no images"));
            return;
        }
        console.log(info(`Image expiry dry run: ${ result.configured } of ${ result.total } images would be deleted with ${ JSON.stringify(days) }`));
        for (const dryRunDays of DRY_RUN_DAYS) {
            console.log(info(`Image expiry dry run: ${ result[`days${ dryRunDays }`] } images with ${ dryRunDays } days for ${ types.join(", ") }`));
        }
    }

    private static async deleteExpired(cutoffs: Cutoffs, limit: number): Promise<void> {
        // the cursor is read in small batches so it doesn't time out on the server between them
        const cursor = Cape.aggregate<ExpiredImage>([
            ...this.groupByImage({inUse: this.inUse(cutoffs), animated: {$max: "$animated"}}),
            {$match: {inUse: false}},
            {$limit: limit}
        ]).allowDiskUse(true).cursor({batchSize: 1000});

        let deleted = 0;
        let missing = 0;
        let failed = 0;
        const deleteBatch = async (batch: ExpiredImage[]) => {
            const start = Date.now();
            const token = await this.getBatchToken();
            const results = await Promise.allSettled(batch.map(async image => {
                const result = await ImageGuard.delete(image._id, () => this.deleteImage(image, cutoffs, token));
                if (result === "deleted") deleted++;
                if (result === "missing") missing++;
            }));
            const errors = results.filter((result): result is PromiseRejectedResult => result.status === "rejected").map(result => result.reason);
            failed += errors.length;
            errors.forEach(e => captureUpstreamError(e, "imageExpiry"));
            // single failures are picked up again by the next run, but don't keep going if nothing works
            if (errors.length >= batch.length) {
                throw errors[0];
            }
            await new Promise(resolve => setTimeout(resolve, Math.max(0, BATCH_INTERVAL_MILLIS - (Date.now() - start))));
        };

        try {
            let batch: ExpiredImage[] = [];
            for await (const image of cursor) {
                batch.push(image);
                if (batch.length >= BATCH_SIZE) {
                    await deleteBatch(batch);
                    batch = [];
                }
            }
            if (batch.length > 0) {
                await deleteBatch(batch);
            }
        } finally {
            await cursor.close();
            console.log(info(`Image expiry: deleted ${ deleted } images, ${ missing } were already missing, ${ failed } failed`));
        }
    }

    private static async deleteImage(image: ExpiredImage, cutoffs: Cutoffs, token: string): Promise<"in use" | "deleted" | "missing"> {
        const imageHash = image._id;
        // the cape may have been loaded again since the run started
        const inUse = await Cape.exists({
            imageHash: imageHash,
            $nor: cutoffs.map(cutoff => ({type: cutoff.type, time: {$lt: cutoff.time}}))
        }).exec();
        if (inUse) {
            return "in use";
        }

        if (image.animated) {
            await this.deleteFromCloudflare(`capes/${ imageHash }_animated`, token);
        }
        let deleted;
        try {
            deleted = await this.deleteFromCloudflare(`capes/${ imageHash }`, token);
        } catch (e) {
            if (image.animated) {
                // the animation is already gone, so the capes need a new upload even though the base image is left
                await this.markExpired(imageHash);
            }
            throw e;
        }
        await this.markExpired(imageHash);
        return deleted ? "deleted" : "missing";
    }

    /**
     * Marks every cape with the image, so whichever is loaded next uploads it again
     */
    private static async markExpired(imageHash: string): Promise<void> {
        await Cape.updateMany({imageHash: imageHash}, {$set: {imageExpired: true}}).exec();
        Caching.invalidateCapeImageInfo(imageHash);
        PopularCapes.removeImage(imageHash);
    }

    /**
     * Retries once, since a failed request may still have deleted the image. In that case the retry gets a 404.
     *
     * @returns false if the image doesn't exist
     */
    private static async deleteFromCloudflare(id: string, token: string, retry: boolean = true): Promise<boolean> {
        try {
            await Requests.axiosInstance.request({
                method: "DELETE",
                url: `https://batch.imagedelivery.net/images/v1/${ encodeURIComponent(id) }`,
                headers: {
                    "Authorization": "Bearer " + token
                }
            });
            return true;
        } catch (e) {
            if (e.response?.status === 404) {
                return false;
            }
            if (retry) {
                await new Promise(resolve => setTimeout(resolve, DELETE_RETRY_MILLIS));
                return this.deleteFromCloudflare(id, token, false);
            }
            throw e;
        }
    }

    /**
     * Requests with a batch token don't count towards the global api rate limit, which uploads depend on
     */
    private static async getBatchToken(): Promise<string> {
        if (!this.batchToken || this.batchToken.expiresAt - Date.now() < BATCH_TOKEN_MIN_REMAINING_MILLIS) {
            const response = await Requests.axiosInstance.request({
                method: "GET",
                url: `https://api.cloudflare.com/client/v4/accounts/${ config.cloudflare.accountId }/images/v1/batch_token`,
                headers: {
                    "Authorization": "Bearer " + config.cloudflare.apiToken
                }
            });
            const {token, expiresAt} = response.data.result;
            this.batchToken = {token: token, expiresAt: Date.parse(expiresAt)};
        }
        return this.batchToken.token;
    }

}
