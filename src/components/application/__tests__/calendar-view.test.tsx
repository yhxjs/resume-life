// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import React from "react";
import { CalendarInterviewCard } from "../calendar-view/calendar-interview-card";
import { WeekCalendarGrid } from "../calendar-view/week-calendar-grid";
import { AgendaListView } from "../calendar-view/agenda-list-view";
import { ApplicationCalendarView } from "../calendar-view/application-calendar-view";
import { type Application, type CalendarInterviewEvent } from "@/lib/applications-types";

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

describe("Calendar view components", () => {
  const mockEvent: CalendarInterviewEvent = {
    id: 1,
    application_id: 10,
    company: "字节跳动",
    role: "高级前端工程师",
    salary_range: "35k-50k",
    round_name: "技术二面",
    interview_time: "2026-09-23T14:30:00.000Z",
    status: "scheduled",
    interviewer: "王架构师",
    location: "腾讯会议 (ID: 999-888-777)",
    meeting_url: "https://meeting.tencent.com/dm/test",
    reminder_minutes: 30,
    notes: "系统设计与并发优化",
    jd: "React Next.js Node.js",
    resume_id: 1,
    interview_id: null,
    interview_series_id: null,
    stage: "interview",
    preparation_tasks: [
      { id: 101, title: "复习系统设计高并发", done: false, due_time: "2026-09-23T12:00:00.000Z", created_at: "" },
    ],
  };

  it("会议链接复制失败就近显示完整链接，清除旧成功，等待时禁用并可重试", async () => {
    const copy = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
    const event = { ...mockEvent, meeting_url: "https://meeting.example/join?token=A%2BB&mode=guest#room" };
    render(<CalendarInterviewCard event={event} currentTime={0} />);
    const button = screen.getByTitle("复制会议链接");
    fireEvent.click(button);
    await screen.findByRole("button", { name: "已复制 ✓" });
    let reject!: (reason: Error) => void;
    copy.mockReturnValueOnce(new Promise<void>((_resolve, no) => { reject = no; }));
    fireEvent.click(button);
    expect(screen.queryByRole("button", { name: "已复制 ✓" })).toBeNull();
    expect((button as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { reject(new Error("denied")); });
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText(event.meeting_url).textContent).toBe(event.meeting_url);
    expect(alert.textContent).toContain("手动复制");
    fireEvent.click(button);
    await screen.findByRole("button", { name: "已复制 ✓" });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(copy).toHaveBeenLastCalledWith(event.meeting_url);
    expect(screen.getByRole("link", { name: /进入会议/ }).getAttribute("href")).toBe(event.meeting_url);
  });

  it("会议链接变化后不把旧成功或迟到失败显示到新链接旁", async () => {
    const copy = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
    const { rerender } = render(<CalendarInterviewCard event={mockEvent} currentTime={0} />);
    fireEvent.click(screen.getByTitle("复制会议链接"));
    await screen.findByRole("button", { name: "已复制 ✓" });
    const updated = { ...mockEvent, meeting_url: "https://meeting.example/new" };
    rerender(<CalendarInterviewCard event={updated} currentTime={0} />);
    expect(screen.queryByRole("button", { name: "已复制 ✓" })).toBeNull();
    let reject!: (reason: Error) => void;
    copy.mockReturnValueOnce(new Promise<void>((_resolve, no) => { reject = no; }));
    fireEvent.click(screen.getByTitle("复制会议链接"));
    rerender(<CalendarInterviewCard event={{ ...updated, meeting_url: "" }} currentTime={0} />);
    await act(async () => { reject(new Error("denied")); });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByTitle("复制会议链接")).toBeNull();
  });

  const mockApp: Application = {
    id: 10,
    company: "字节跳动",
    role: "高级前端工程师",
    flow_status: "active", batch_name: "", hiring_stage: null, stage_changed_at: "", terminal_stage: null, terminal_reason: "", terminal_at: "",
    salary_range: "35k-50k",
    stage: "interview",
    resume_id: 1,
    jd: "React Next.js Node.js",
    interview_id: null,
    interview_series_id: null,
    next_interview_at: "2026-09-23T14:30:00.000Z",
    notes: "系统设计与并发优化",
    created_at: "",
    updated_at: "",
    interviews: [
      {
        id: 1,
        application_id: 10,
        round_name: "技术二面",
        interview_time: "2026-09-23T14:30:00.000Z",
        status: "scheduled",
        interviewer: "王架构师",
        notes: "系统设计与并发优化",
        created_at: "",
        updated_at: "",
      },
    ],
  };

  it("renders CalendarInterviewCard with company, round name, interviewer, location, meeting url, and mock interview link", () => {
    render(<CalendarInterviewCard event={mockEvent} currentTime={0} />);
    for (const detail of [/字节跳动/, /高级前端工程师/, /技术二面/, /王架构师/, /腾讯会议/, /待面试/, /紧迫准备/, /复习系统设计高并发/]) {
      expect(screen.getByText(detail)).toBeTruthy();
    }
    expect(screen.getByRole("link", { name: /进入会议/ }).getAttribute("href")).toBe(mockEvent.meeting_url);
    expect(screen.getByRole("link", { name: /模考/ }).getAttribute("href")).toBe("/interviews?applicationId=10");
    expect(screen.getByTitle("导出此场面试到外部日历 (.ics)")).toBeTruthy();
  });

  it("renders WeekCalendarGrid with 7 weekday columns", () => {
    const weekDays = [
      new Date(2026, 8, 21),
      new Date(2026, 8, 22),
      new Date(2026, 8, 23),
      new Date(2026, 8, 24),
      new Date(2026, 8, 25),
      new Date(2026, 8, 26),
      new Date(2026, 8, 27),
    ];
    const eventsByDay = new Map<string, CalendarInterviewEvent[]>();
    eventsByDay.set("2026-09-23", [mockEvent]);

    render(
      <WeekCalendarGrid weekDays={weekDays} eventsByDay={eventsByDay} currentTime={0} />
    );
    expect(screen.getAllByRole("time").map(day => day.getAttribute("datetime"))).toEqual([
      "2026-09-21", "2026-09-22", "2026-09-23", "2026-09-24", "2026-09-25", "2026-09-26", "2026-09-27",
    ]);
    expect(screen.getByText("字节跳动")).toBeTruthy();
    expect(screen.getByText("1场")).toBeTruthy();
  });

  it("renders AgendaListView with upcoming sections", () => {
    // 设置为未来的时间，确保归入待进行面试分组
    const futureTime = new Date(Date.now() + 1000 * 60 * 60 * 24 * 3).toISOString();
    const futureEvent = { ...mockEvent, interview_time: futureTime };
    render(<AgendaListView events={[futureEvent]} currentTime={0} />);
    expect(screen.getByText("待进行面试 (1)")).toBeTruthy();
    expect(screen.getByText("字节跳动")).toBeTruthy();
  });

  it("renders ApplicationCalendarView shell with week navigation buttons and export calendar button", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(mockEvent.interview_time));
    render(<ApplicationCalendarView applications={[mockApp]} />);
    for (const name of [/上周/, /^本周$/, /下周/, /导出日历/, /周日历/, /议程清单/]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
    expect(screen.getByText(/本周 1 场面试/)).toBeTruthy();
  });

  it("到期后自动更新紧迫提示，但不改变用户选中的参考周", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-30T10:00:00Z"));
    const scheduledNow = new Date().toISOString();
    const currentApp = {
      ...mockApp,
      interviews: mockApp.interviews!.map((interview) => ({ ...interview, interview_time: scheduledNow })),
      preparation_tasks: [{ id: 101, title: "演示待办", done: false, due_time: "2026-09-30T10:00:30Z", created_at: "" }],
    };
    render(<ApplicationCalendarView applications={[currentApp]} />);
    expect(screen.getByText(/本周 1 场面试/)).toBeDefined();
    expect(screen.getAllByText(/即将截止/)).toHaveLength(2);
    fireEvent.click(screen.getByTitle("查看下一周"));
    expect(screen.getByText(/本周 0 场面试/)).toBeDefined();
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByText(/已逾期/)).toBeDefined();
    expect(screen.getByText(/本周 0 场面试/)).toBeDefined();
  });

  it("保持挂载时更新卡片倒计时、截止提示和议程历史分类", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-30T10:00:00Z"));
    const currentApp = {
      ...mockApp,
      interviews: mockApp.interviews!.map((interview) => ({ ...interview, interview_time: "2026-09-30T10:20:00Z", reminder_minutes: 15 })),
      preparation_tasks: [{ id: 101, title: "准备示例", done: false, due_time: "2026-09-30T10:00:30Z", created_at: "" }],
    };
    render(<ApplicationCalendarView applications={[currentApp]} />);
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByText(/仅剩 20m/)).toBeDefined();
    act(() => vi.advanceTimersByTime(5 * 60_000));
    expect(screen.getByText(/仅剩 15m/)).toBeDefined();
    expect(screen.getAllByText(/已逾期/).length).toBe(2);
    act(() => vi.advanceTimersByTime(16 * 60_000));
    expect(screen.queryByText(/仅剩/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /议程清单/ }));
    expect(screen.getByText("待进行面试 (1)")).toBeDefined();
    act(() => vi.advanceTimersByTime(121 * 60_000));
    expect(screen.getByText("待进行面试 (0)")).toBeDefined();
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("跨本地午夜更新今天标记且保持参考周", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 8, 30, 23, 59, 30));
    render(<ApplicationCalendarView applications={[]} />);
    act(() => vi.advanceTimersByTime(1));
    const today = () => screen.getByRole("time", { current: "date" });
    expect(today().getAttribute("datetime")).toBe("2026-09-30");
    expect(within(today()).getByText("今天")).toBeTruthy();
    act(() => vi.advanceTimersByTime(60_000));
    expect(today().getAttribute("datetime")).toBe("2026-10-01");
    expect(within(today()).getByText("今天")).toBeTruthy();
    expect(screen.getByText(/2026年9月28日 - 10月4日/)).toBeDefined();
  });
});
