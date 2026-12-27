import { ICape, ICapeDocument } from "./typings/ICapeDocument";
import { CapeInfo, ImageUrls } from "./typings/CapeInfo";
import { HAS_NO_CAPE, Maybe } from "./util";
import { CapeType } from "./typings/CapeType";
import { CapeLoader } from "./loaders/CapeLoader";
import * as Sentry from "@sentry/node";
import { User } from "./typings/User";
import { Cape } from "./database/schemas/cape";
import { CapeImageInfo, Caching } from "./Caching";
import { CapeError, CapeErrorCode } from "./typings/CapeError";
import { debug, info, warn } from "./util/colors";
import * as hasha from "hasha";
import * as crypto from "crypto";
import { LoadedCapeInfo } from "./typings/LoadedCapeInfo";
import * as bufferImageSize from "buffer-image-size";
import { getConfig } from "./typings/Configs";
import { Coordinates, Size, Transforms } from "./typings";
import { CanvasRenderingContext2D, createCanvas, Image } from "canvas";
import * as GIFEncoder from "gifencoder"
import exp = require("constants");
import { Buffer } from "node:buffer";
import * as FormData from "form-data";
import { Requests } from "./Requests";
import { PopularCape } from "./typings/PopularCape";
import { ImageGuard } from "./ImageGuard";
import { Caches, SimpleCache, Time } from "@inventivetalent/loading-cache";

const config = getConfig();

// Providers that can't be loaded from anymore. Capes stored from them are still served
export const RETIRED_TYPES: CapeType[] = [
    CapeType.SKINMC // blocks automated requests
];

/**
 * Types that can have stored capes, including retired ones
 */
export const STORED_TYPES: string[] = Object.values(CapeType);

/**
 * Types that can be loaded
 */
export const SUPPORTED_TYPES: string[] = [];

export const LOADERS: { [t: string]: CapeLoader } = {};
Object.values(CapeType).forEach(async (t) => {
    try {
        let loader = await import(`${ __dirname }/loaders/${ t }`);
        LOADERS[t] = new loader.default() as CapeLoader;
        if (!RETIRED_TYPES.includes(t)) {
            SUPPORTED_TYPES.push(t);
        }
    } catch (e) {
        console.warn(warn(`Failed to init cape loader ${ t }`));
        console.warn(e);
        Sentry.captureException(e);
    }
})

// Don't bother with capes already fetched within the last 10mins
const RECENT_CAPE_SECONDS = 600;

export class CapeHandler {

    // failed loads aren't saved, so they are kept here to not try them again right away
    // requested type and player -> uuid the player had
    private static readonly failedLoads: SimpleCache<string, string> = Caches.builder()
        .expireAfterWrite(Time.seconds(RECENT_CAPE_SECONDS))
        .expirationInterval(Time.minutes(1))
        .build<string, string>();

    static playerQuery(player: string): { player: string } | { lowerPlayerName: string } {
        if (player.length < 20) { // name
            return {lowerPlayerName: player.toLowerCase()};
        } else { // uuid
            return {player: player.toLowerCase()};
        }
    }

    static async findLatestCape(type: CapeType, player: string): Promise<Maybe<ICape>> {
        const cape = await Cape.findOne({...this.playerQuery(player), type: type}).sort({time: -1}).lean<ICape>().exec();
        return cape || undefined;
    }

    /**
     * Latest cape of each type for the player, in a single query
     */
    static async findLatestCapes(player: string): Promise<Map<string, ICape>> {
        const latest: { _id: string, cape: ICape }[] = await Cape.aggregate([
            {$match: this.playerQuery(player)},
            {$sort: {type: 1, time: -1}},
            {$group: {_id: "$type", cape: {$first: "$$ROOT"}}}
        ]).exec();
        const capes = new Map<string, ICape>();
        for (const entry of latest) {
            capes.set(entry._id, entry.cape);
        }
        return capes;
    }

    /**
     * @returns the last known cape if it can't be loaded, undefined if there is none
     */
    static async getOrLoadCape(type: CapeType, player: string): Promise<Maybe<LoadedCapeInfo>> {
        return this.loadCape(type, player, await this.findLatestCape(type, player));
    }

    static async getOrLoadCapes(types: CapeType[], player: string): Promise<Maybe<LoadedCapeInfo>[]> {
        const existingCapes = await this.findLatestCapes(player);
        return Promise.all(types.map(type => this.loadCape(type, player, existingCapes.get(type))));
    }

    private static async loadCape(type: CapeType, player: string, existingCape: Maybe<ICape>): Promise<Maybe<LoadedCapeInfo>> {
        if (existingCape) {
            if (Math.floor(Date.now() / 1000) - existingCape.time < RECENT_CAPE_SECONDS) { // time is in seconds
                return {
                    cape: Caching.cacheCape(existingCape),
                    changed: false
                };
            }
        }

        const failedLoadKey = `${ type }|${ player }`;
        let uuid = this.failedLoads.getIfPresent(failedLoadKey);
        if (!uuid) {
            const user = await Caching.getUser(player);
            if (!user || !user.valid || !user.uuid || !user.name) {
                throw new CapeError(CapeErrorCode.INVALID_PLAYER, "player not found", 404);
            }
            if (!SUPPORTED_TYPES.includes(type)) {
                throw new Error("invalid cape type");
            }
            const loader = LOADERS[type];

            console.log(info(`Loading ${ type } cape for ${ user.name } (${ user.uuid })`));
            try {
                const extraData: Record<string, string> = {};
                const loadedCape = await loader.fetchCape(user.name, user.uuid, extraData);
                const imageHash = loadedCape ? hasha(loadedCape) : HAS_NO_CAPE;
                return await ImageGuard.load(imageHash, () => this.saveCape(type, user, loader, existingCape, loadedCape, imageHash, extraData));
            } catch (e) {
                if (!(e instanceof CapeError) || e.code !== CapeErrorCode.LOAD_FAILED) {
                    throw e;
                }
                console.warn(warn(`Failed to load ${ type } cape for ${ user.name } (${ user.uuid })`));
                uuid = user.uuid;
                this.failedLoads.put(failedLoadKey, uuid);
            }
        }

        // existingCape can belong to a previous owner of the name, or have changed since it was read
        const lastCape = await this.findLatestCape(type, uuid);
        return lastCape ? {
            cape: Caching.cacheCape(lastCape),
            changed: false
        } : undefined;
    }

    private static async saveCape(type: CapeType, user: User, loader: CapeLoader, existingCape: Maybe<ICape>, loadedCape: Maybe<Buffer>, imageHash: string, extraData: Record<string, string>): Promise<LoadedCapeInfo> {
        const time = Math.floor(Date.now() / 1000);
        if (existingCape && imageHash === existingCape.imageHash) {
            console.log(debug(`Updating time of existing ${ type } cape for ${ user.uuid } (${ existingCape.hash })`));
            const set: Partial<ICape> = {
                time: time
            };
            if (!existingCape.firstTime) {
                set.firstTime = existingCape.time;
            }
            if (Object.keys(extraData).length > 0) {
                set.extraData = extraData;
            }
            const update: any = {$set: set};
            if (existingCape.views) {
                // $inc so concurrent loads don't lose each other's increments
                update.$inc = {views: 1};
            } else {
                set.views = 2;
            }
            const updatedCape = await Cape.findOneAndUpdate({hash: existingCape.hash}, update, {new: true}).lean<ICape>().exec();
            // existingCape was read before fetching the image, which may have expired since then
            if (loadedCape && updatedCape?.imageExpired) {
                const {uploaded, animationFrames} = await this.uploadCapeImages(imageHash, type, user, loader, loadedCape, bufferImageSize(loadedCape));
                if (uploaded && (animationFrames > 0 || !updatedCape.animated)) {
                    delete updatedCape.imageExpired;
                }
            }
            return {
                cape: Caching.cacheCape(updatedCape || {...existingCape, ...set}),
                changed: false
            };
        } else {
            const capeHash = this.capeHash(imageHash, user.uuid!, type, time);
            const capeSizeAndType = loadedCape ? bufferImageSize(loadedCape) : {width: 0, height: 0, type: ""};

            console.log(info(`Saving new ${ type } cape for ${ user.name } (${ capeHash } ${ capeSizeAndType.width }x${ capeSizeAndType.height })`));
            const {cdn, uploaded, animationFrames, frameDelay} = loadedCape
                ? await this.uploadCapeImages(imageHash, type, user, loader, loadedCape, capeSizeAndType)
                : {cdn: undefined, uploaded: true, animationFrames: -1, frameDelay: -1};
            const cape = new Cape(<ICapeDocument>{
                hash: capeHash,
                player: user.uuid!.toLowerCase(),
                playerName: user.name,
                lowerPlayerName: user.name!.toLowerCase(),
                type: type,
                time: time,
                firstTime: time,
                extension: capeSizeAndType.type,
                imageHash: imageHash,
                width: capeSizeAndType.width || 0,
                height: capeSizeAndType.height || 0,
                cdn: cdn
            });
            if (!uploaded && !await this.isImageStored(imageHash, animationFrames > 0)) {
                // makes the next load try the upload again
                cape.imageExpired = true;
            }
            if (animationFrames > 0) {
                cape.animationFrames = animationFrames;
                cape.frameDelay = frameDelay;
                cape.animated = true;
            }
            if (Object.keys(extraData).length > 0) {
                cape.extraData = extraData;
            }
            return {
                cape: Caching.cacheCape((await cape.save()).toObject() as ICape),
                changed: true
            }
        }
    }

    /**
     * Uploads the base image and, for animated capes, the animation.
     * Once they are stored, capes sharing them are no longer marked as expired.
     */
    private static async uploadCapeImages(imageHash: string, type: CapeType, user: User, loader: CapeLoader, image: Buffer, size: Size): Promise<{ cdn?: string, uploaded: boolean, animationFrames: number, frameDelay: number }> {
        let animationFrames = -1;
        // these can fail, so get them before anything is uploaded
        const frameDelay = await loader.frameDelay(user.uuid, user.name);
        const isAnimated = loader.supportsAnimation && await loader.isAnimated(size.width, size.height, user.uuid!, user.name!);
        const coordinates = await loader.coordinates(isAnimated, user.uuid, user.name);
        const aspectRatio = await loader.aspectRatio(isAnimated, user.uuid, user.name);
        const dynamicCoordinates = loader.dynamicCoordinates;
        console.log(debug(`Uploading base ${ imageHash }...`));
        const cdnUpload = await this.uploadImage(imageHash, type, image, undefined, {type: type});
        console.log(debug(`Uploaded base ${ imageHash } to ${ cdnUpload }`));
        let animatedUploaded = true;
        if (isAnimated) {
            console.log(debug(`Type supports animation, handling animated cape`));
            animatedUploaded = await this.handleAnimatedCape(imageHash, type, aspectRatio, dynamicCoordinates, size, frameDelay, coordinates, image, frames => {
                animationFrames = frames;
            })
        }
        const uploaded = !!cdnUpload && animatedUploaded;
        if (uploaded) {
            const restored: any = {imageHash: imageHash, imageExpired: true};
            if (animationFrames <= 0) {
                // the same image can be animated for another type, which still needs its animation
                restored.animated = {$ne: true};
            }
            await Cape.updateMany(restored, {$unset: {imageExpired: 1}, $set: {cdn: cdnUpload}}).exec();
            Caching.invalidateCapeImageInfo(imageHash);
        }
        return {cdn: cdnUpload || undefined, uploaded: uploaded, animationFrames: animationFrames, frameDelay: frameDelay};
    }

    /**
     * Whether another cape has already stored the image. Without cdn, its upload may have failed.
     */
    private static async isImageStored(imageHash: string, animated: boolean): Promise<boolean> {
        const query: any = {imageHash: imageHash, cdn: "cloudflare", imageExpired: {$ne: true}};
        if (animated) {
            // capes that aren't animated only store the base image
            query.animated = true;
        }
        return !!await Cape.exists(query).exec();
    }

    /**
     * @returns false if there is an animation that could not be uploaded
     */
    static async handleAnimatedCape(name: string, type: CapeType, expectedAspectRatio: number, dynamicCoordinates: boolean, actualSize: Size, frameDelay: number, transforms: Transforms, buffer: Buffer, framesCallback?: (heightMultiplier: number) => void): Promise<boolean> {
        let actualAspectRatio = actualSize.width / actualSize.height;
        let expectedHeight = actualSize.width / expectedAspectRatio;
        let actualHeightMultiplier = actualSize.height / expectedHeight;
        if (actualHeightMultiplier >= 2) {
            if (framesCallback) {
                framesCallback(actualHeightMultiplier);
            }
            const animatedBuffer = await this.makeAnimatedImage(name, type, actualSize, expectedHeight, actualHeightMultiplier, frameDelay, buffer, firstFrame => {
            });
            const meta: any = {
                frameCount: actualHeightMultiplier,
                frameDelay: frameDelay,
                type: type,
                animated: true
            };
            console.log(debug(`Uploading animated ${ name }...`));
            const cdnUpload = await this.uploadImage(name, type, animatedBuffer, "animated", meta);
            console.log(debug(`Uploaded animated ${ name } to ${ cdnUpload }`));
            return !!cdnUpload;
        }
        return true;
    }

    static async makeAnimatedImage(name: string, type: CapeType, actualSize: Size, expectedHeight: number, frameCount: number, frameDelay: number, buffer: Buffer, firstFrameCallback?: (buffer: Buffer) => void): Promise<Buffer> {
        const sourceImage = new Image();
        sourceImage.src = buffer;

        const encoder: GIFEncoder & { out: any } = new GIFEncoder(actualSize.width, expectedHeight) as GIFEncoder & {
            out: any
        };

        const out: Uint8Array[] = [];
        const readStream = encoder.createReadStream();
        const promise = new Promise<Buffer>(resolve => {
            readStream.on('data', chunk => out.push(chunk));
            readStream.on('end', () => {
                resolve(Buffer.concat(out));
            });
        })

        encoder.start();
        encoder.setRepeat(0);
        encoder.setDelay(frameDelay);

        const canvas = createCanvas(actualSize.width, expectedHeight);
        const context = canvas.getContext("2d");
        for (let i = 0; i < frameCount; i++) {
            context.drawImage(sourceImage, 0, i * expectedHeight, actualSize.width, expectedHeight, 0, 0, actualSize.width, expectedHeight);
            if (firstFrameCallback) {
                firstFrameCallback(canvas.toBuffer());
                firstFrameCallback = undefined;
            }
            encoder.addFrame(context as any); //FIXME: seems like the encoder library is outdated
        }
        encoder.finish();

        return promise;
    }


    static async uploadImage(name: string, type: string, buffer: Buffer, suffix?: string, meta?: any): Promise<'cloudflare' | false> {
        try {
            if (await this.uploadImageCloudflare(name, type, buffer, suffix, meta)) {
                return 'cloudflare';
            }
        } catch (e) {
            console.log(e)
            Sentry.captureException(e);
        }
        return false;
    }

    static async uploadImageCloudflare(name: string, type: string, buffer: Buffer, suffix?: string, meta?: any): Promise<Maybe<boolean>> {
        const formData = new FormData();
        formData.append("file", buffer, name);

        let publicId = name;
        const metadata: any = {
            "cape": type
        };
        if (suffix) {
            publicId += "_" + suffix;
            metadata["suffix"] = suffix;
        }
        if (meta) {
            for (const key of Object.keys(meta)) {
                metadata[key] = meta[key];
            }
        }

        formData.append("id", `capes/${ publicId }`);
        formData.append("metadata", JSON.stringify(metadata));

        try {
            const res = await Requests.axiosInstance.request({
                method: "POST",
                url: `https://api.cloudflare.com/client/v4/accounts/${ config.cloudflare.accountId }/images/v1`,
                headers: {
                    "Authorization": "Bearer " + config.cloudflare.apiToken,
                    "Content-Type": `multipart/form-data; boundary=${ formData.getBoundary() }`,
                },
                data: formData
            });
            return true;
        } catch (e) {
            if (e.response?.status === 409) {
                // ids are derived from the image content, so the same image is already stored
                return true;
            }
            if (e.response) {
                console.log(e.response.data)
                console.log(e.response.errors);
            }
            Sentry.captureException(e, {
                extra: {
                    name: name,
                    type: type,
                    suffix: suffix,
                    response: e.response?.data
                }
            });
        }
        return false;
    }

    static async findCapeImageUrl(imageHash: string, transform?: string, preferStill: boolean = false, preferAnimated: boolean = false): Promise<Maybe<string>> {
        const cape = await Caching.getCapeImageInfo(imageHash);
        if (!cape) {
            return undefined;
        }
        return this.findCloudflareCapeImageUrl(cape, transform, preferStill, preferAnimated);
    }

    static async findCloudflareCapeImageUrl(cape: CapeImageInfo, transform?: string, preferStill: boolean = false, preferAnimated: boolean = false): Promise<Maybe<string>> {
        let file = cape.imageHash;
        if (cape.animated) {
            file += "_animated";
        }

        let url = `https://imagedelivery.net/${ config.cloudflare.accountHash }/capes/${ file }`;

        let usePublic = true;
        if (transform) {
            // trim format: top;right;bottom;left
            const coordinates = await LOADERS[cape.type].coordinates(cape.animated);
            if (coordinates[transform]) {
                // the animated image is stored as a gif with the size of a single frame
                const frameHeight = this.frameHeight(cape);
                let [left, top, width, height] = coordinates[transform];

                top = Math.max(0, Math.round(frameHeight * top));
                left = Math.max(0, Math.round(cape.width * left));
                width = Math.min(cape.width, Math.max(1, Math.round(cape.width * width)));
                height = Math.min(frameHeight, Math.max(1, Math.round(frameHeight * height)));

                const right = Math.max(0, cape.width - left - width);
                const bottom = Math.max(0, frameHeight - top - height);

                url += `/trim=${ top };${ right };${ bottom };${ left }`;
                usePublic = false;
            }
        }
        if (cape.animated) {
            if (preferStill) { // Reply with the first frame of the animation, cropped to regular dimensions
                url += `,anim=false`
                usePublic = false;
            } else if (preferAnimated) { // Reply with animation, cropped to regular dimensions
            }
            // Otherwise reply with the full size original cape image, including all the frames
        }

        if (usePublic) {
            url += `/public`;
        }

        return url;
    }

    static frameHeight(cape: Pick<ICape, "height" | "animated" | "animationFrames">): number {
        return cape.animated ? Math.floor(cape.height / cape.animationFrames!) : cape.height;
    }

    /**
     * Links straight to the cdn, since a gallery page would run into the rate limit of /img
     */
    static async makePopularCape(cape: ICape, players: number): Promise<PopularCape> {
        const popular: PopularCape = {
            type: cape.type,
            imageHash: cape.imageHash,
            players: players,
            animated: !!cape.animated,
            width: cape.width,
            height: this.frameHeight(cape),
            imageUrl: "https://api.capes.dev/img/" + cape.imageHash,
            imageUrls: {
                still: {front: (await this.findCloudflareCapeImageUrl(cape, "front", true))!},
                animated: {}
            }
        };
        if (cape.animated) {
            popular.imageUrls.animated.front = await this.findCloudflareCapeImageUrl(cape, "front", false, true);
        }
        return popular;
    }

    static capeHash(imageHash: string, uuid: string, type: CapeType, time: number) {
        let content = type + "_" + uuid + "_" + imageHash + "_" + time;
        return crypto.createHash("sha1").update(content).digest("hex");
    }


    static makeCapeInfo(cape: ICape, message: boolean = false, changed: boolean = false): CapeInfo | any {
        let hasNoCape = cape.imageHash === HAS_NO_CAPE;
        let hasImage = !hasNoCape && !cape.imageExpired;
        let json: CapeInfo | any = {
            hash: cape.hash,
            player: cape.player,
            playerName: cape.playerName,
            type: cape.type,
            time: cape.time,
            width: cape.width,
            fullWidth: cape.width,
            height: this.frameHeight(cape),
            fullHeight: cape.height,
            extension: cape.extension,
            animated: cape.animated,
            exists: !hasNoCape,
            imageHash: hasNoCape ? null : cape.imageHash,
            capeUrl: hasNoCape ? null : ("https://api.capes.dev/get/" + cape.hash),
            imageUrl: hasImage ? ("https://api.capes.dev/img/" + cape.imageHash) : null // deprecated
        };
        if (!hasNoCape && cape.animated) {
            json.animationFrames = cape.animationFrames;
        }
        if (!hasNoCape && cape.imageExpired) {
            json.imageExpired = true;
            json.imageUrls = {base: {}, still: {}, animated: {}};
        }
        if (hasImage) {
            if (cape.animated) {
                json.stillImageUrl = "https://api.capes.dev/img/" + cape.imageHash + "?still"; // deprecated
                json.animatedImageUrl = "https://api.capes.dev/img/" + cape.imageHash + "?animated"; // deprecated
            } else {
                // default to regular image for consistency
                json.stillImageUrl = "https://api.capes.dev/img/" + cape.imageHash; // deprecated
            }
            let imageUrls: ImageUrls = {
                base: {
                    full: json.imageUrl
                },
                still: {},
                animated: {}
            };
            let loader = LOADERS[cape.type];
            if (loader) {
                let coordinates = loader.coordinates();
                let baseUrl = "https://api.capes.dev/img/";
                imageUrls["still"]["full"] = baseUrl + cape.imageHash + "?still";
                if (cape.animated) {
                    imageUrls["animated"]["full"] = baseUrl + cape.imageHash + "?animated";
                }
                for (let transform in coordinates) {
                    let transformUrl = baseUrl + transform + "/" + cape.imageHash;
                    json[transform + "ImageUrl"] = transformUrl;
                    imageUrls["base"]["" + transform] = transformUrl;
                    imageUrls["still"]["" + transform] = transformUrl + "?still";
                    if (cape.animated) {
                        imageUrls["animated"]["" + transform] = transformUrl + "?animated";
                    }
                }
            }
            json.imageUrls = imageUrls;
        }
        if (typeof changed !== "undefined") {
            json.changed = changed;
        }
        if (message) {
            json.msg = hasNoCape ? "Player has no cape" : "Cape found"
        }
        return json;
    }


}
