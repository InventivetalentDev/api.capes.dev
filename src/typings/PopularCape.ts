import { CapeType } from "./CapeType";

export interface PopularCape {
    type: CapeType;
    imageHash: string;
    players: number;

    animated: boolean;
    width: number;
    height: number;

    imageUrl: string;
    imageUrls: {
        still: { front: string; };
        animated: { front?: string; };
    };
}
