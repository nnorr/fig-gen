// An interface instance inside a generate block: its member nets carry the
// block's scope (g.l_if.data) and references inside and outside resolve to them.
interface link_if;
    logic [31:0] data;
endinterface

module stage (
    input  logic        clk,
    input  logic [31:0] d_i,
    output logic [31:0] q_o
);
    always_ff @(posedge clk) q_o <= d_i;
endmodule

module iface_gen_top #(parameter bit USE = 1) (
    input  logic        clk,
    input  logic [31:0] in_i,
    output logic [31:0] out_o
);
    if (USE) begin : g
        link_if l_if ();
        assign l_if.data = in_i;
        stage u_a (.clk, .d_i(l_if.data), .q_o(out_o));
    end
endmodule
