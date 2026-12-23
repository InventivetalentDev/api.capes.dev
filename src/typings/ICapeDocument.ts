import { Document, Model } from "mongoose";
import { CapeType } from "./CapeType";
import { Maybe } from "../util";

/**
 * Plain cape fields, as returned by lean queries
 */
export interface ICape {
    hash: string;

    player: string;
    lowerPlayerName: string;
    playerName: string;

    type: CapeType;
    extension: string;
    imageHash: string;

    time: number;
    firstTime: number;

    views: number;

    animated: boolean;
    animationFrames?: number;
    frameDelay?: number;

    width: number;
    height: number;

    cdn?: string;
    // the image was deleted from the cdn (see ImageExpiry) or failed to upload, the next load uploads it again
    imageExpired?: boolean;

    extraData?: Record<string, any>;
}

export interface ICapeDocument extends Document, ICape {
}

export interface ICapeModel extends Model<ICapeDocument> {
    findByHash(hash: string): Promise<Maybe<ICape>>;
}
