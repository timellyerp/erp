import { isTuitionExemptStudent } from "@/lib/students/studentRte";

describe("isTuitionExemptStudent", () => {
  it("exempts staff children", () => {
    expect(isTuitionExemptStudent({ residencyType: "Day Scholar", isStaffChild: true })).toBe(true);
  });
  it("exempts RTE students", () => {
    expect(isTuitionExemptStudent({ residencyType: "RTE", isStaffChild: false })).toBe(true);
  });
  it("does not exempt ordinary students", () => {
    expect(isTuitionExemptStudent({ residencyType: "Day Scholar" })).toBe(false);
    expect(isTuitionExemptStudent({ residencyType: "Hosteller", isStaffChild: null })).toBe(false);
  });
});
