// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import type { RpcClient } from "./platform-gateway-client";

// Every panel is bound to one conversation. The gateway derives user, device and owner.
export type WorkbenchProps = {
  threadId: string;
  client: RpcClient;
  call: (family: string, action: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  projectRoot?: string;
  online: boolean;
  openThread: (threadId: string) => void;
  requestComputer?: () => void;
  computerSettings?: () => void;
  language: string;
  available?: (family:string, action:string) => boolean;
};
