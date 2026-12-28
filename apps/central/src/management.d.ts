// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
export function identity(): Promise<string | undefined>;
export function enroll(): Promise<{ deviceId: string; phrase: string; expiresIn: number }>;
export function login(password: string, remember: boolean): Promise<unknown>;
export function logout(): Promise<unknown>;
export function connect(): Promise<unknown>;
export function read(path: string): Promise<unknown>;
export function change(path: string, body: unknown): Promise<unknown>;
