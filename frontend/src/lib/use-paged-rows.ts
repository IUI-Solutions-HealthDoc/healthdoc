"use client";

import { useState } from "react";

/**
 * Pages for a list that is already in the browser. A page number past the end,
 * after a search or a delete, falls back to the last page with rows on it.
 */
export function usePagedRows<Row>(rows: readonly Row[], initialSize = 10) {
  const [wanted, setPage] = useState(0);
  const [rowsPerPage, setSize] = useState(initialSize);
  const page = Math.min(wanted, Math.max(0, Math.ceil(rows.length / rowsPerPage) - 1));
  return {
    visible: rows.slice(page * rowsPerPage, (page + 1) * rowsPerPage),
    pager: {
      count: rows.length,
      page,
      rowsPerPage,
      onPageChange: setPage,
      onRowsPerPageChange: (size: number) => {
        setSize(size);
        setPage(0);
      },
    },
  };
}
