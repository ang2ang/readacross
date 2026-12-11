export async function recognizeImageText(
    imageUrl: string,
    langs: string,
    onProgress?: (percent: number) => void
): Promise<string> {
    const { createWorker } = await import('tesseract.js');
    const worker = await createWorker(langs, 1, onProgress ? {
        logger: (m) => {
            if (m.status === 'recognizing text') {
                onProgress(Math.round(m.progress * 100));
            }
        },
    } : undefined);
    try {
        const { data: { text } } = await worker.recognize(imageUrl);
        return text.trim();
    } finally {
        await worker.terminate();
    }
}
