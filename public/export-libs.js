let pdfLibraries;

export function loadPdfLibraries() {
  if (!pdfLibraries) {
    pdfLibraries = Promise.all([
      import('jspdf'),
      import('jspdf-autotable')
    ]).then(([jspdf, autoTable]) => ({
      jsPDF: jspdf.jsPDF,
      autoTable: autoTable.default
    }));
  }
  return pdfLibraries;
}
