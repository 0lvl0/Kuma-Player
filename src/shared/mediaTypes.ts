export const audioExtensions = ["wav", "mp3", "flac", "m4a", "ogg"] as const;
export const stableAudioExtensions = ["wav", "mp3"] as const;
export const videoExtensions = ["mp4", "webm", "mkv"] as const;
export const stableVideoExtensions = ["mp4"] as const;
export const imageExtensions = ["jpg", "jpeg", "png", "webp", "gif"] as const;
export const subtitleExtensions = ["srt", "vtt", "lrc", "ass"] as const;

export type MediaType = "audio" | "video" | "image" | "subtitle";
