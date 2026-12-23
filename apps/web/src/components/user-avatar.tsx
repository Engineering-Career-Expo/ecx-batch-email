import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

interface UserAvatarProps {
  seed: string;
  className?: string;
}

let avatarModules: Promise<[typeof import("@dicebear/core"), typeof import("@dicebear/notionists")]>;

function loadAvatarModules() {
  avatarModules ??= Promise.all([import("@dicebear/core"), import("@dicebear/notionists")]);
  return avatarModules;
}

export function UserAvatar({ seed, className }: UserAvatarProps) {
  const [src, setSrc] = useState<string>();

  useEffect(() => {
    let active = true;
    loadAvatarModules()
      .then(([core, notionists]) => {
        if (!active) return;
        setSrc(
          core
            .createAvatar(notionists, {
              seed,
              backgroundColor: ["cfe6f5", "fde7c2", "fdd8d5"],
              backgroundType: ["solid"],
            })
            .toDataUri(),
        );
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [seed]);

  if (!src)
    return (
      <span
        aria-hidden
        className={cn("block shrink-0 rounded-full bg-gradient-to-br from-ecx-blue/30 to-primary/30", className)}
      />
    );
  return <img src={src} alt="" className={cn("shrink-0 rounded-full", className)} />;
}
