/**
 * Keeps loads and deletions of the same image apart, so a cape can't be saved with an image that is being deleted.
 * Loads don't block each other, since many players share the same image. Only covers a single process.
 */
export class ImageGuard {

    private static readonly loading: Map<string, number> = new Map();
    private static readonly deleting: Map<string, Promise<unknown>> = new Map();

    /**
     * Waits for a running deletion of the image before loading
     */
    static async load<T>(imageHash: string, load: () => Promise<T>): Promise<T> {
        while (this.deleting.has(imageHash)) {
            await this.deleting.get(imageHash);
        }
        this.loading.set(imageHash, (this.loading.get(imageHash) || 0) + 1);
        try {
            return await load();
        } finally {
            const remaining = this.loading.get(imageHash)! - 1;
            if (remaining > 0) {
                this.loading.set(imageHash, remaining);
            } else {
                this.loading.delete(imageHash);
            }
        }
    }

    /**
     * @returns undefined without deleting if the image is being loaded or already being deleted
     */
    static async delete<T>(imageHash: string, del: () => Promise<T>): Promise<T | undefined> {
        if (this.loading.has(imageHash) || this.deleting.has(imageHash)) {
            return undefined;
        }
        const deletion = del();
        // loads only need to know when it's done, errors are handled by the caller
        this.deleting.set(imageHash, deletion.catch(() => undefined));
        try {
            return await deletion;
        } finally {
            this.deleting.delete(imageHash);
        }
    }

}
