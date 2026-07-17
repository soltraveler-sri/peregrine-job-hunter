"use client";

import type { ReactNode } from "react";
import { Button } from "@/components/ui";

export const OPEN_STEERING_EVENT = "peregrine:open-steering";

export function OpenSteeringButton({ children }: { children: ReactNode }) {
  return (
    <Button
      variant="ghost"
      onClick={() => window.dispatchEvent(new Event(OPEN_STEERING_EVENT))}
    >
      {children}
    </Button>
  );
}
