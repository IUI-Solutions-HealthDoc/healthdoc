import Box from "@mui/material/Box";
import TablePagination from "@mui/material/TablePagination";

import { useLocale, type MessageKey } from "@/lib/i18n";
import { meridian } from "@/styles/theme";

export interface TablePagerProps {
  count: number;
  /** Zero-based, as MUI counts. */
  page: number;
  rowsPerPage: number;
  rowsPerPageOptions?: number[];
  onPageChange?: (page: number) => void;
  onRowsPerPageChange?: (rowsPerPage: number) => void;
}

const PAGE_BUTTON: Record<"first" | "last" | "next" | "previous", MessageKey> = {
  first: "table.firstPage",
  last: "table.lastPage",
  next: "table.nextPage",
  previous: "table.previousPage",
};

/** The footer of every paged table: how many rows, which ones, and the arrows. */
export function TablePager({
  count,
  page,
  rowsPerPage,
  rowsPerPageOptions = [10, 25, 50],
  onPageChange,
  onRowsPerPageChange,
}: TablePagerProps) {
  const { t } = useLocale();
  return (
    <Box
      sx={{
        borderTop: `1px solid ${meridian.border}`,
        backgroundColor: "rgb(244 246 249 / 0.65)",
      }}
    >
      <TablePagination
        component="div"
        count={count}
        page={page}
        rowsPerPage={rowsPerPage}
        rowsPerPageOptions={rowsPerPageOptions}
        labelRowsPerPage={t("table.rowsPerPage")}
        labelDisplayedRows={({ from, to, count: total }) => t("table.range", { from, to, count: total })}
        getItemAriaLabel={(type) => t(PAGE_BUTTON[type])}
        onPageChange={(_, newPage) => onPageChange?.(newPage)}
        onRowsPerPageChange={(e) => onRowsPerPageChange?.(parseInt(e.target.value, 10))}
        sx={{
          color: meridian.textSecondary,
          overflow: "hidden",
          "& .MuiToolbar-root": {
            flexWrap: "wrap",
            gap: 1,
            minHeight: 56,
            px: 2,
          },
          "& .MuiTablePagination-selectLabel, & .MuiTablePagination-displayedRows": {
            fontSize: "0.8125rem",
            fontWeight: 500,
            margin: 0,
          },
          // The border belongs to the box around both the number and the
          // arrow. On the number alone, the arrow sat across its edge.
          "& .MuiTablePagination-input": {
            marginRight: 2,
            marginLeft: 1,
            borderRadius: "8px",
            border: `1px solid ${meridian.border}`,
            backgroundColor: meridian.surface,
          },
          "& .MuiTablePagination-select": {
            paddingRight: "28px !important",
          },
          "& .MuiTablePagination-selectIcon": {
            right: 6,
          },
          "& .MuiTablePagination-actions": {
            marginLeft: 1.5,
          },
          "& .MuiIconButton-root": {
            color: meridian.brandPrimary,
            borderRadius: "8px",
          },
        }}
      />
    </Box>
  );
}
