import { createFileRoute } from "@tanstack/react-router";

import { Shell } from "../shell/shell";

export const Route = createFileRoute("/")({ component: Shell });
