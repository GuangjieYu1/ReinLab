/**
 * 共用感知层 · 天气（54-swarm-v2-core §3）。
 *
 * 封装 explore/weather 的只读天气查询，保持探索台原导出不变；
 * 统一标注 provider、WGS84 坐标、查询时间、观测时间或超预报范围。
 */
import type { LngLat } from "@reinlab/contracts";
import {
  fetchStopWeather as baseFetchStopWeather,
  FORECAST_DAYS,
  type StopWeatherResult,
  type WeatherState,
  type WeatherTransport,
} from "../explore/weather";

export { FORECAST_DAYS };
export type { StopWeatherResult, WeatherState, WeatherTransport };

export type SensedWeatherResult = StopWeatherResult & {
  provider: "open-meteo";
  coordinateSystem: "WGS84";
  latitude: number;
  longitude: number;
  /** 本次宿主发起查询的时间。 */
  queriedAt: string;
  /** 观测/取数时间；超预报范围未发起取数时为 null。 */
  observedAt: string | null;
  forecastDays: number;
  forecastRange: { days: number; fromDate: string | null };
  outOfRange: boolean;
  coordinateNote: string;
  note: string;
};

/** 只读天气查询：标注观测时间或超出预报范围（不拿气候均值冒充预报）。 */
export async function fetchStopWeather(
  input: Parameters<typeof baseFetchStopWeather>[0],
): Promise<SensedWeatherResult> {
  const queriedAt = input.now ? input.now.toISOString() : new Date().toISOString();
  const result = await baseFetchStopWeather(input);
  const observedAt = result.fetchedAt ?? null;
  const outOfRange = result.state === "out_of_range";
  const fromDate = result.fromDate ?? null;
  const note =
    result.state === "ok"
      ? `Open-Meteo 逐时预报，观测时间 ${observedAt ?? queriedAt}；坐标为 WGS84。`
      : result.state === "out_of_range"
        ? `超出 ${FORECAST_DAYS} 天预报范围${fromDate ? `，约 ${fromDate} 起可查` : ""}；未返回猜测数据。`
        : `天气取数失败：${result.reason ?? "上游不可用"}；不把失败写成“未找到”。`;
  return {
    ...result,
    provider: "open-meteo",
    coordinateSystem: "WGS84",
    latitude: input.at[1],
    longitude: input.at[0],
    queriedAt,
    observedAt,
    forecastDays: FORECAST_DAYS,
    forecastRange: { days: FORECAST_DAYS, fromDate },
    outOfRange,
    coordinateNote: "输入坐标按 WGS84 解释，直接传给 Open-Meteo，不做 GCJ-02 偏移。",
    note,
  };
}

/** 语义别名：天气查询。 */
export const queryWeather = fetchStopWeather;
