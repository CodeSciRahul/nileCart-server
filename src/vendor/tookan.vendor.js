import { appConfig } from "../config/index.js";

export class TookanServiceError extends Error {
  constructor(message, { statusCode = 502, tookanStatus, raw } = {}) {
    super(message);
    this.name = "TookanServiceError";
    this.statusCode = statusCode;
    this.tookanStatus = tookanStatus;
    this.raw = raw;
  }
}

export const isTookanConfigured = () =>
  Boolean(appConfig.tookan?.enabled && appConfig.tookan?.apiKey);

const assertTookanConfigured = () => {
  if (!appConfig.tookan?.enabled) {
    throw new TookanServiceError("Tookan delivery integration is disabled.", {
      statusCode: 503,
    });
  }
  if (!appConfig.tookan?.apiKey) {
    throw new TookanServiceError("TOOKAN_API_KEY is not configured.", {
      statusCode: 503,
    });
  }
};

const mapTookanStatusToHttp = (tookanStatus) => {
  switch (Number(tookanStatus)) {
    case 100:
      return 400; // PARAMETER_MISSING
    case 101:
      return 502; // INVALID_KEY
    case 201:
      return 400; // SHOW_ERROR_MESSAGE
    case 404:
      return 404; // ERROR_IN_EXECUTION
    default:
      return 502;
  }
};

/**
 * Low-level POST request wrapper for Tookan v2 REST API.
 * Injects `api_key` into the JSON body and never exposes it in errors or logs.
 */
export const tookanRequest = async (path, body = {}, { timeoutMs } = {}) => {
  assertTookanConfigured();

  const baseUrl = (appConfig.tookan.baseUrl || "https://api.tookanapp.com/v2").replace(
    /\/$/,
    ""
  );
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = `${baseUrl}${normalizedPath}`;
  const effectiveTimeout = timeoutMs || appConfig.tookan.timeoutMs || 10000;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        ...body,
        api_key: appConfig.tookan.apiKey,
      }),
      signal: controller.signal,
    });

    const text = await response.text();
    let payload = {};

    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        throw new TookanServiceError(
          `Invalid JSON response from Tookan (${normalizedPath})`,
          { statusCode: 502, raw: text }
        );
      }
    }

    if (response.status === 429) {
      throw new TookanServiceError("Tookan API rate limit exceeded", {
        statusCode: 429,
        raw: payload,
      });
    }

    if (!response.ok) {
      throw new TookanServiceError(
        payload?.message || `Tookan HTTP error ${response.status}`,
        {
          statusCode: response.status >= 500 ? 502 : response.status,
          tookanStatus: payload?.status,
          raw: payload,
        }
      );
    }

    if (payload?.status != null && Number(payload.status) !== 200) {
      throw new TookanServiceError(
        payload?.message || `Tookan error status ${payload.status}`,
        {
          statusCode: mapTookanStatusToHttp(payload.status),
          tookanStatus: Number(payload.status),
          raw: payload,
        }
      );
    }

    return payload;
  } catch (err) {
    if (err instanceof TookanServiceError) {
      throw err;
    }

    if (err?.name === "AbortError") {
      throw new TookanServiceError(`Tookan request timed out (${normalizedPath})`, {
        statusCode: 504,
      });
    }

    throw new TookanServiceError(
      err?.message || `Tookan network error (${normalizedPath})`,
      { statusCode: 502 }
    );
  } finally {
    clearTimeout(timer);
  }
};

export const createMultipleTasks = (payload) =>
  tookanRequest("/create_multiple_tasks", payload);

export const createTask = (payload) => tookanRequest("/create_task", payload);

export const getJobDetails = ({
  jobIds,
  includeTaskHistory = 1,
  jobAdditionalInfo = 1,
  includeJobReport = 0,
}) =>
  tookanRequest("/get_job_details", {
    job_ids: jobIds.map((id) => Number(id)),
    include_task_history: includeTaskHistory,
    job_additional_info: jobAdditionalInfo,
    include_job_report: includeJobReport,
  });

export const getJobDetailsByOrderId = ({
  orderIds,
  includeTaskHistory = 1,
}) =>
  tookanRequest("/get_job_details_by_order_id", {
    order_ids: orderIds.map(String),
    include_task_history: includeTaskHistory,
  });

export const getRelatedTasks = (pickupDeliveryRelationship) =>
  tookanRequest("/get_related_tasks", {
    pickup_delivery_relationship: String(pickupDeliveryRelationship),
  });

export const editTask = (payload) => tookanRequest("/edit_task", payload);

export const changeJobDate = ({ jobIds, layoutType = 0, startTime, endTime }) =>
  tookanRequest("/change_job_date", {
    job_ids: jobIds.map(String),
    layout_type: layoutType,
    start_time: startTime,
    end_time: endTime,
  });

export const cancelTask = (jobIds) =>
  tookanRequest("/cancel_task", {
    job_id: Array.isArray(jobIds) ? jobIds.map(String).join(",") : String(jobIds),
    job_status: 9,
  });

export const deleteTask = (jobId) =>
  tookanRequest("/delete_task", {
    job_id: Number(jobId),
  });

export const assignTask = ({ jobId, fleetId, teamId, jobStatus }) =>
  tookanRequest("/assign_task", {
    job_id: Number(jobId),
    ...(fleetId != null ? { fleet_id: Number(fleetId) } : {}),
    ...(teamId != null ? { team_id: Number(teamId) } : {}),
    ...(jobStatus != null ? { job_status: String(jobStatus) } : {}),
  });

export const assignFleetToRelatedTasks = ({
  pickupDeliveryRelationship,
  teamId,
  fleetId,
  notify = 1,
  geofence = 0,
  jobStatus = "0",
}) =>
  tookanRequest("/assign_fleet_to_related_tasks", {
    pickup_delivery_relationship: String(pickupDeliveryRelationship),
    team_id: Number(teamId),
    ...(fleetId != null ? { fleet_id: Number(fleetId) } : {}),
    notify,
    geofence,
    job_status: String(jobStatus),
  });

export const reAutoAssignTask = (jobId) =>
  tookanRequest("/re_autoassign_task", {
    job_id: Number(jobId),
  });

export const readyToDispatch = ({ jobId, message }) =>
  tookanRequest("/ready_to_dispatch", {
    job_id: Number(jobId),
    ...(message ? { message } : {}),
  });

export const getFleetLocation = (fleetId) =>
  tookanRequest("/get_fleet_location", {
    fleet_id: Number(fleetId),
  });

export const getAllFleets = (payload = {}) =>
  tookanRequest("/get_all_fleets", payload);

export const viewTeams = () => tookanRequest("/view_teams", {});

export const viewRegions = ({ userId, regionId } = {}) =>
  tookanRequest("/view_regions", {
    ...(userId != null ? { user_id: String(userId) } : {}),
    ...(regionId != null ? { region_id: Number(regionId) } : {}),
  });

export const getFareEstimate = (payload) =>
  tookanRequest("/get_fare_estimate", payload);

export const setTookanSharedSecretKey = (secret) =>
  tookanRequest("/set_tookan_shared_secret_key", {
    tookan_shared_secret: secret,
  });
