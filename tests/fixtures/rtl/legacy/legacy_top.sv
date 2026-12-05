// A clocked child with a part-select load, under a parent: enough to exercise
// CELL module resolution, clocked sensitivity and SEL widths in the adapter.
module legacy_child (
  input  logic        clk_i,
  input  logic [31:0] wide_i,
  output logic [15:0] low_o
);
  always_ff @(posedge clk_i) low_o <= wide_i[15:0];
endmodule

module legacy_top (
  input  logic        clk_i,
  input  logic [31:0] wide_i,
  output logic [15:0] low_o
);
  legacy_child u_child (.clk_i, .wide_i, .low_o);
endmodule
