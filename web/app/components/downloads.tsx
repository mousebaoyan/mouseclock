// Links to download a cohort's programs (design §13): files the API serves, not pages.
export function Downloads({ cohort }: { cohort: number }) {
  return (
    <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
      <span className="text-muted-foreground">下载 {cohort} 届的全部项目：</span>
      <a href={`/api/v1/export?cohort=${cohort}&format=csv`} download className="link">
        CSV（可用 Excel 直接打开）
      </a>
      <a href={`/api/v1/export?cohort=${cohort}&format=json`} download className="link">
        JSON（包含全部字段和原文证据）
      </a>
    </p>
  );
}
