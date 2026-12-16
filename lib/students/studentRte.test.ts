import { isStaffChildStudent, isTuitionExemptStudent } from "@/lib/students/studentRte";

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

describe("isStaffChildStudent", () => {
  it("treats residency type Staff Child as a staff child", () => {
    expect(isStaffChildStudent({ residencyType: "Staff Child" })).toBe(true);
    expect(isStaffChildStudent({ residencyType: " staff  child " })).toBe(true);
    expect(isTuitionExemptStudent({ residencyType: "Staff Child" })).toBe(true);
  });
  it("does not match other residency types without the flag", () => {
    expect(isStaffChildStudent({ residencyType: "Day Scholar" })).toBe(false);
    expect(isStaffChildStudent({ residencyType: "Hosteller", isStaffChild: true })).toBe(true);
  });
});
