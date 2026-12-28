import { api, newIdempotencyKey } from "@/lib/api";

export interface Department {
  id: string;
  name: string;
  name_hi?: string | null;
  code: string;
  facility_id: string;
  is_active: boolean;
  /** False for one no doctor consults in, such as the pharmacy. */
  takes_appointments: boolean;
}

export interface Room {
  id: string;
  department_id: string;
  room_number: string;
  is_active: boolean;
}

interface ListResponse<T> {
  items: T[];
  page: number;
  page_size: number;
  total: number;
}

export function listDepartments(): Promise<ListResponse<Department>> {
  return api<ListResponse<Department>>("/departments?page=1&page_size=100");
}

/** Every room. The server gives at most 100 a page, and a search over only the
 * first page would say that the hospital's 101st room does not exist. */
export async function listRooms(): Promise<ListResponse<Room>> {
  const first = await api<ListResponse<Room>>("/departments/rooms?page=1&page_size=100");
  const items = [...first.items];
  for (let page = 2; items.length < first.total; page++) {
    const next = await api<ListResponse<Room>>(`/departments/rooms?page=${page}&page_size=100`);
    if (next.items.length === 0) break;
    items.push(...next.items);
  }
  return { ...first, items };
}

export function createDepartment(
  name: string,
  code: string,
  name_hi?: string | null,
  takesAppointments = true,
): Promise<Department> {
  return api<Department>("/departments", {
    method: "POST",
    idempotencyKey: newIdempotencyKey(),
    body: JSON.stringify({
      name,
      code,
      takes_appointments: takesAppointments,
      ...(name_hi && name_hi.trim() ? { name_hi: name_hi.trim() } : {}),
    }),
  });
}

export function updateDepartment(
  departmentId: string,
  payload: Partial<Pick<Department, "name" | "name_hi" | "code" | "is_active" | "takes_appointments">>,
): Promise<Department> {
  return api<Department>(`/departments/${departmentId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function createRoom(departmentId: string, roomNumber: string): Promise<Room> {
  return api<Room>("/departments/rooms", {
    method: "POST",
    idempotencyKey: newIdempotencyKey(),
    body: JSON.stringify({ department_id: departmentId, room_number: roomNumber }),
  });
}

export function updateRoom(
  roomId: string,
  payload: Partial<Pick<Room, "room_number" | "is_active">>,
): Promise<Room> {
  return api<Room>(`/departments/rooms/${roomId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}
