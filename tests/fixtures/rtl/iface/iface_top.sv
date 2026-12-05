// An interface instance inside a module body: wiring, not a block (issue #15).
interface link_if;
    logic        valid;
    logic [31:0] data;
endinterface

module stage (
    input  logic        clk, rst_n,
    input  logic [31:0] d_i,
    output logic [31:0] q_o
);
    always_ff @(posedge clk or negedge rst_n)
        if (!rst_n) q_o <= '0; else q_o <= d_i;
endmodule

module iface_top (
    input  logic        clk, rst_n,
    input  logic [31:0] in_i,
    output logic [31:0] out_o
);
    link_if l_if ();
    assign l_if.valid = 1'b1;
    assign l_if.data  = in_i;
    stage u_a (.clk, .rst_n, .d_i(l_if.data), .q_o(out_o));
endmodule
