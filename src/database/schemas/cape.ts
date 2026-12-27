import { model, Schema } from "mongoose";
import { ICape, ICapeDocument, ICapeModel } from "../../typings/ICapeDocument";
import { CapeType } from "../../typings/CapeType";
import { HAS_NO_CAPE, Maybe } from "../../util";


export const CapeSchema: Schema<ICapeDocument, ICapeModel> = new Schema({
    hash: {
        type: String,
        index: true,
        unique: true
    },
    player: {
        type: String,
        minLength: 32,
        maxLength: 32
    },
    lowerPlayerName: {
        type: String,
        minLength: 2,
        maxLength: 16
    },
    playerName: {
        type: String,
        minLength: 2,
        maxLength: 16
    },
    type: {
        type: String,
        enum: Object.values(CapeType)
    },
    time: {
        type: Number,
        index: true
    },
    firstTime: {
        type: Number
    },
    views: {
        type: Number
    },
    animated: {
        type: Boolean
    },
    animationFrames: {
        type: Number
    },
    frameDelay: {
        type: Number
    },
    extension: String,
    imageHash: {
        type: String,
        index: true
    },
    width: Number,
    height: Number,
    cdn: String,
    imageExpired: Boolean,
    extraData: Schema.Types.Mixed
});

// player/lowerPlayerName + type + time serve the latest-cape and history lookups without an in-memory sort,
// type + imageHash lets the stats count capes per type from the index alone
CapeSchema.index({ player: 1, type: 1, time: -1 });
CapeSchema.index({ lowerPlayerName: 1, type: 1, time: -1 });
CapeSchema.index({ type: 1, imageHash: 1 });
// lets the popular capes count the players of an image without fetching the documents.
// Image hashes are hex, so they all sort before HAS_NO_CAPE. This leaves out the records without a cape, which are most of the collection
CapeSchema.index({ type: 1, imageHash: 1, player: 1 }, { partialFilterExpression: { imageHash: { $lt: HAS_NO_CAPE } } });
// has every field the image expiry reads, so it can group all capes by image without fetching the documents
CapeSchema.index({ imageHash: 1, type: 1, time: 1, imageExpired: 1, animated: 1 });
// only contains expired capes, so restoring an image doesn't read every cape that shares it.
// Named because the default name is taken by the full imageHash index
CapeSchema.index({ imageHash: 1 }, { name: "expiredImageHash", partialFilterExpression: { imageExpired: true } });


CapeSchema.statics.findByHash = function (hash: string): Promise<Maybe<ICape>> {
    return Cape.findOne({ hash: hash }).lean<ICape>().exec().then(cape => cape || undefined);
}

export const Cape: ICapeModel = model<ICapeDocument, ICapeModel>("Cape", CapeSchema);
