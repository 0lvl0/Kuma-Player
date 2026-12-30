export type RouteService = "comic" | "nas" | "kikoeru";
export type RouteMode = "auto" | "primary" | "alternate";
export interface RouteSource {
  service: RouteService;
  primary: string;
}
export interface RouteStatus {
  primary: string;
  alternate: string;
  mode: RouteMode;
  choices: string[];
  username?: string | null;
  active: string | null;
  local: boolean;
}
export interface RouteChange extends RouteSource {
  alternate: string;
  mode: RouteMode;
  token?: string;
  username?: string;
  password?: string;
}
export interface ServiceRoutes {
  get: (source: RouteSource) => Promise<RouteStatus>;
  save: (change: RouteChange) => Promise<RouteStatus>;
  check: (source: RouteSource) => Promise<RouteStatus>;
  onChange: (callback: (service: RouteService | null) => void) => () => void;
}
