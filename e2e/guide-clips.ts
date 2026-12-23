import clips from "./guide-clips.json";

/** Stable ids and user-guide captions for each e2e workflow movie. */
export type GuideClip = {
  id: string;
  /** Overlay caption in the Handshake product slideshow. */
  description: string;
  youtubeUrl?: string;
};

export const GUIDE_CLIPS = clips as Record<string, GuideClip>;

export function clipForTitle(title: string): GuideClip | undefined {
  return GUIDE_CLIPS[title];
}
