import type { Device } from "./cloud";
import type { DashboardAccount } from "./dashboard";

let email: string | undefined;
let devices: Device[] = [
  { id: "preview", name: "작업실 PC", os: "Windows 11", online: true, allowKeyless: true },
  { id: "field", name: "사무실 노트북", os: "Windows 11", online: true, allowKeyless: false },
  { id: "home", name: "홈 데스크톱", os: "Windows 10", online: false, allowKeyless: true },
];

export const previewAccount: DashboardAccount = {
  async identity() { return email; },
  async login() { email = "preview@example.invalid"; },
  async logout() { email = undefined; },
  async request(action, input = {}) {
    if (!email) throw Error("로그인 상태에서 사용할 수 있습니다.");
    if (action === "list") return { devices };
    if (action === "forget" && "device" in input) {
      devices = devices.filter(device => device.id !== input.device);
      return {};
    }
    throw Error("모의 계정에서 지원하지 않는 기능입니다.");
  },
};
